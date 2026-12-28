import http from 'node:http';
import { performance } from 'node:perf_hooks';

import { supportedEndpointMethods } from '../endpoint.js';
import {
  apiVersionLogMetadata,
  applyApiVersionHeaders,
  resolveEndpointApiVersion
} from '../api-version.js';
import {
  isMainModule,
  resolveCricketApp
} from '../app.js';
import { createServices } from '../domain.js';
import {
  expectationFailed,
  toHttpError
} from '../errors.js';
import { frozenPlain, isPlainObject } from '../immutable.js';
import { mergeDefaultHeaders } from './headers.js';
import { resolveLogger } from '../logger.js';
import { normalizeObservability } from '../observability.js';
import { assertKnownOptions } from '../options.js';
import { createDatabaseConnection } from '../persistence/database.js';
import { createDatabaseObservation } from '../persistence/observability.js';
import { bindPluginServices } from '../plugin.js';
import { applyRules } from '../rule.js';
import {
  createNoopTrace,
  createTrace
} from '../trace.js';
import { routeIdentityFor } from '../route-identity.js';
import {
  isHttpResponse,
  getResponseError,
  resolveHttpResponse,
  respond,
  withHeaders,
  withResponseHeaders,
  withResponseCleanup
} from '../response.js';
import {
  assertRequestBodySize,
  assertAllowedHost,
  completeRequestBody,
  createBaseRequest,
  maxBodyBytesFor,
  safeRequestSnapshot
} from './request.js';
import { createRuntimeLifecycle } from './lifecycle.js';
import { createRequestTracker } from './requests.js';
import { createFetchRequest } from './fetch.js';
import {
  protocolHostDefinition,
  protocolHostsOverlap,
  protocolHostOverlapsEndpoint
} from '../protocol-host.js';
import { closeServer, listen, serverOrigin } from './server.js';
import {
  allowedMethodsForPath,
  endpointWithPrefix,
  joinPaths,
  matchRoute,
  prepareRoutes
} from './router.js';
import {
  createResponseWriter,
  normalizeResponseHeaders as normalizeHttpResponseHeaders,
  safeResponseSnapshot
} from './response.js';

let lifecycleControllerKey = Symbol('cricket.lifecycleController');
let setupResultKeys = new Set([
  'cleanup',
  'dependencies',
  'services',
  'protocolHosts'
]);

function throwFailures(errors, message) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, message);
}

function toArray(value) {
  if (!value)
    return [];

  return Array.isArray(value) ? value : [value];
}

function normalizeSetupResult(result) {
  if (result === undefined)
    return {
      dependencies: {},
      services: {},
      protocolHosts: [],
      cleanup: undefined
    };

  if (!isPlainObject(result))
    throw new Error('setup must return { dependencies, services, protocolHosts, cleanup } or undefined');

  assertKnownOptions(result, setupResultKeys, 'setup');

  let dependencies = result.dependencies === undefined ? {} : result.dependencies;
  let services = result.services === undefined ? {} : result.services;

  if (!isPlainObject(dependencies))
    throw new Error('setup dependencies must be a plain object');

  if (!isPlainObject(services))
    throw new Error('setup services must be a plain object');

  let protocolHosts = result.protocolHosts ?? [];
  if (!Array.isArray(protocolHosts) || protocolHosts.some(host => !protocolHostDefinition(host)))
    throw new Error('setup protocolHosts must contain Cricket protocol host descriptors');
  let protocolHostNames = new Set();
  for (let host of protocolHosts) {
    let name = protocolHostDefinition(host).name;
    if (protocolHostNames.has(name))
      throw new Error(`setup protocolHosts has duplicate host name ${name}`);
    protocolHostNames.add(name);
  }
  for (let [index, host] of protocolHosts.entries()) {
    for (let other of protocolHosts.slice(index + 1)) {
      if (protocolHostsOverlap(host, other))
        throw new Error(`setup protocolHosts ${protocolHostDefinition(host).name} and ${protocolHostDefinition(other).name} own overlapping HTTP paths`);
    }
  }

  if (result.cleanup !== undefined && typeof result.cleanup !== 'function')
    throw new Error('setup cleanup must be a function');

  return {
    dependencies,
    services,
    protocolHosts: Object.freeze([...protocolHosts]),
    cleanup: result.cleanup
  };
}

async function cleanupRuntime(setupCleanup, db, protocolHosts = []) {
  let errors = [];
  for (let cleanup of [
    ...protocolHosts.map(host => protocolHostDefinition(host)?.close),
    setupCleanup,
    db && (() => db.destroy())
  ]) {
    try {
      await cleanup?.();
    } catch (error) {
      errors.push(error);
    }
  }
  throwFailures(errors, 'Runtime cleanup failed');
}

function setupDependenciesFor(setup, db) {
  if (db && Object.hasOwn(setup.dependencies, 'db'))
    throw new Error('setup dependencies must not include db when database is configured');

  return {
    ...setup,
    dependencies: {
      ...(db ? { db } : {}),
      ...setup.dependencies
    },
    cleanup: () => cleanupRuntime(setup.cleanup, db, setup.protocolHosts)
  };
}

function setupWithLifecycleCleanup(setup, {
  lifecycleController,
  requests,
  fetchShutdownController,
  closeObservability
}) {
  let cleaning;
  return {
    ...setup,
    cleanup() {
      if (cleaning) return cleaning;
      requests.stop();
      lifecycleController.shuttingDown();
      if (!fetchShutdownController.signal.aborted)
        fetchShutdownController.abort(new Error('Cricket runtime is shutting down'));
      cleaning = (async () => {
        let errors = [];
        for (let cleanup of [requests.idle, closeObservability, setup.cleanup]) {
          try {
            await cleanup?.();
          } catch (error) {
            errors.push(error);
          }
        }
        lifecycleController.stopped();
        throwFailures(errors, 'Runtime cleanup failed');
      })();
      return cleaning;
    }
  };
}

async function resolveMiddleware(middleware, runtime) {
  let value = typeof middleware === 'function'
    ? await middleware(runtime)
    : middleware;

  return toArray(value);
}

function defaultNotFound(request) {
  return respond(404, {
      error: {
        code: 'NOT_FOUND',
        message: `No route for ${request.method} ${request.path}`
      }
  });
}

function methodNotAllowed(request, allowedMethods) {
  return withHeaders(
    respond(405, {
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: `Method ${request.method} is not allowed for ${request.path}`
      }
    }),
    {
      Allow: allowedMethods.join(', ')
    }
  );
}

function endpointWithRequestBodyLimits(endpoint, requestBodyLimits) {
  let operationId = routeIdentityFor(endpoint).operationId;
  let limits = requestBodyLimits && Object.hasOwn(requestBodyLimits, operationId)
    ? requestBodyLimits[operationId]
    : undefined;
  if (!limits)
    return endpoint;

  let multipart = endpoint.multipart === true ? {} : endpoint.multipart;
  return {
    ...endpoint,
    maxBodyBytes: limits.maxBytes,
    multipart: {
      ...multipart,
      maxBytes: limits.maxBytes,
      ...(limits.maxFileBytes === undefined ? {} : { maxFileBytes: limits.maxFileBytes })
    }
  };
}

function optionsResponse(allowedMethods) {
  return withHeaders(respond(204), {
      Allow: allowedMethods.join(', ')
  });
}

function responseWithDefaultHeaders(response, defaults) {
  if (!Object.keys(defaults).length)
    return response;

  return withResponseHeaders(response, mergeDefaultHeaders(defaults, response.headers));
}

/**
 * Check for a response header without caring how the app cased the name.
 *
 * @param {Record<string, any>} headers
 * @param {string} name
 * @returns {boolean}
 */
function hasHeader(headers = {}, name) {
  let normalized = name.toLowerCase();

  return Object.keys(headers).some(header => header.toLowerCase() === normalized);
}

/**
 * Add a framework response header unless the handler already set it.
 *
 * @param {Record<string, any>} headers
 * @param {string} name
 * @param {string|undefined} value
 * @returns {Record<string, any>}
 */
function withDefaultHeader(headers, name, value) {
  if (value === undefined || hasHeader(headers, name))
    return headers;

  return {
    ...headers,
    [name]: value
  };
}

/**
 * Format a deprecation sunset value for the HTTP Sunset header.
 *
 * @param {string|undefined} sunset
 * @returns {string|undefined}
 */
function sunsetHeaderValue(sunset) {
  if (!sunset)
    return undefined;

  let time = Date.parse(sunset);

  if (Number.isNaN(time))
    return undefined;

  return new Date(time).toUTCString();
}

/**
 * Infer the successor target used by the Link header.
 *
 * Structured replacements use their path. String replacements may be a URL,
 * path, or readable operation text such as `POST /sdk/screenshots/batch`.
 *
 * @param {string|{ path?: string }|undefined} replacement
 * @returns {string|undefined}
 */
function replacementLinkTarget(replacement) {
  if (!replacement)
    return undefined;

  if (typeof replacement === 'object')
    return replacement.path;

  if (/^https?:\/\//.test(replacement) || replacement.startsWith('/'))
    return replacement;

  let pathMatch = replacement.match(/\s(\/\S+)$/);
  return pathMatch?.[1];
}

/**
 * Build the RFC-style successor Link header for a deprecated endpoint.
 *
 * @param {{ replacement?: string|object }} deprecation
 * @returns {string|undefined}
 */
function deprecationLinkHeader(deprecation) {
  let target = replacementLinkTarget(deprecation.replacement);

  if (!target)
    return undefined;

  return `<${target}>; rel="successor-version"`;
}

/**
 * Add opt-in deprecation response headers while preserving explicit handler headers.
 *
 * @param {object} response
 * @param {object|undefined} deprecation
 * @returns {object}
 */
function applyDeprecationHeaders(response, deprecation) {
  if (deprecation?.headers !== true)
    return response;

  let headers = response?.headers ?? {};

  headers = withDefaultHeader(headers, 'Deprecation', 'true');
  headers = withDefaultHeader(headers, 'Sunset', sunsetHeaderValue(deprecation.sunset));
  headers = withDefaultHeader(headers, 'Link', deprecationLinkHeader(deprecation));

  return withHeaders(response, headers);
}

/**
 * Return route event metadata for deprecated endpoints.
 *
 * @param {object} endpoint
 * @returns {{ deprecation?: object }}
 */
function deprecationMetadata(endpoint) {
  return endpoint.deprecation ? { deprecation: endpoint.deprecation } : {};
}

/**
 * Compose request middleware while counting only each middleware's own work.
 *
 * Middleware wraps the rest of the request, so naive duration tracking would
 * double-count downstream route/handler time. The wrapped `next()` subtracts
 * downstream time and keeps the middleware bucket useful.
 *
 * @param {Function[]} middleware
 * @param {Function} finalHandler
 * @param {object} [timing]
 * @returns {Function}
 */
function composeMiddleware(middleware, finalHandler, timing) {
  return middleware.reduceRight(
    (next, runMiddleware) => async requestContext => {
      if (!timing)
        return await runMiddleware(requestContext, next);

      let downstreamMs = 0;
      let wrappedNext = async nextRequestContext => {
        let start = performance.now();

        try {
          return await next(nextRequestContext);
        } finally {
          downstreamMs += performance.now() - start;
        }
      };
      let start = performance.now();

      try {
        return await runMiddleware(requestContext, wrappedNext);
      } finally {
        timing.add('middlewareMs', Math.max(0, performance.now() - start - downstreamMs));
      }
    },
    finalHandler
  );
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Record small request lifecycle timings with a monotonic clock.
 *
 * These numbers are intentionally sparse. They explain where time went without
 * becoming a profiler, storage backend, or source of request/body data.
 *
 * @returns {{add: Function, startedAt: number, snapshot: Function, time: Function}}
 */
function createTimingRecorder() {
  let startedAt = performance.now();
  let phases = {};

  function add(name, value) {
    phases[name] = roundMs((phases[name] ?? 0) + value);
  }

  function time(name, action) {
    let start = performance.now();

    try {
      let result = action();

      if (result?.then)
        return result.finally(() => add(name, performance.now() - start));

      add(name, performance.now() - start);
      return result;
    } catch (error) {
      add(name, performance.now() - start);
      throw error;
    }
  }

  function snapshot(terminalName) {
    let totalMs = roundMs(performance.now() - startedAt);

    return {
      ...phases,
      ...(terminalName ? {
        [terminalName]: totalMs
      } : {}),
      totalMs
    };
  }

  return {
    add,
    startedAt,
    snapshot,
    time
  };
}

function closeClientErrorSocket(error, socket, logger) {
  try {
    logger.error('server.client_error', {
      code: error?.code,
      bytesParsed: error?.bytesParsed
    });
  } catch {
    // Parser-level errors should never create a logging failure path.
  }

  if (!socket.writable) {
    socket.destroy();
    return;
  }

  let status = error?.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
  let reason = status === 431
    ? 'Request Header Fields Too Large'
    : 'Bad Request';

  socket.end([
    `HTTP/1.1 ${status} ${reason}`,
    'Connection: close',
    'Content-Length: 0',
    '',
    ''
  ].join('\r\n'));
}

function closeUnsupportedProtocolSocket(req, socket, logger, event) {
  try {
    logger.warn('server.unsupported_protocol', {
      event,
      method: req?.method
    });
  } catch {
    // Unsupported protocol paths should never create a logging failure path.
  }

  if (!socket.writable) {
    socket.destroy();
    return;
  }

  socket.end([
    'HTTP/1.1 400 Bad Request',
    'Connection: close',
    'Content-Length: 0',
    '',
    ''
  ].join('\r\n'));
}

function createNodeServer(handle, logger) {
  function serve(req, res, options) {
    // An accepted keep-alive response can become idle after close() starts.
    res.once('finish', () => {
      if (!server.listening)
        queueMicrotask(() => server.closeIdleConnections());
    });
    return handle(req, res, options);
  }
  let server = http.createServer(serve);

  server.on('checkContinue', (req, res) => {
    void serve(req, res, {
      expectContinue: true
    });
  });
  server.on('checkExpectation', (req, res) => {
    void serve(req, res, { unsupportedExpectation: true });
  });
  server.on('clientError', (error, socket) => {
    closeClientErrorSocket(error, socket, logger);
  });
  server.on('connect', (req, socket) => {
    closeUnsupportedProtocolSocket(req, socket, logger, 'connect');
  });
  server.on('upgrade', (req, socket) => {
    closeUnsupportedProtocolSocket(req, socket, logger, 'upgrade');
  });

  return server;
}

function logRuntimeEvent(logger, level, event, metadata) {
  try {
    logger[level](event, metadata);
  } catch {
    // Logging must never create a response failure path.
  }
}

function baseContextFor({
  lifecycle,
  logger,
  services,
  setup,
  trace
}) {
  return {
    ...setup.dependencies,
    lifecycle,
    logger,
    services,
    trace
  };
}

async function resolveContext(appContract, {
  baseContext,
  request,
  setup
}) {
  if (!appContract.context)
    return baseContext;

  let appContext = await appContract.context({
    app: appContract,
    request,
    dependencies: setup.dependencies,
    lifecycle: baseContext.lifecycle,
    logger: baseContext.logger,
    services: baseContext.services,
    trace: baseContext.trace
  }) ?? {};

  return {
    ...appContext,
    ...baseContext
  };
}

async function resolveRequestContext(appContract, requestContext, {
  request = requestContext.request,
  setup
}) {
  let context = await resolveContext(appContract, {
    baseContext: requestContext.context,
    request,
    setup
  });

  return {
    ...requestContext,
    context,
    request
  };
}

function withMatchedParams(request, match) {
  return {
    ...request,
    params: match?.params ?? {}
  };
}

function safeErrorSnapshot(error) {
  return {
    code: error?.code,
    name: error?.name
  };
}

/**
 * Start response writing and retain its terminal logging and observer work.
 *
 * Finish and close are observed at the Node response boundary so traces can
 * distinguish completed responses from client disconnects without changing how
 * handlers return response objects.
 *
 */
function writeObservedResponse(writer, response, {
  logger,
  replay,
  request,
  requestId,
  route,
  timing,
  maxBodyBytes,
  declineRequestBody,
  skipRequestDrain,
  finishDatabase
}) {
  let onTerminal = createResponseTerminalObserver({
    logger,
    replay,
    request,
    requestId,
    route,
    timing,
    finishDatabase,
    response: () => safeResponseSnapshot(response, {
      method: request.method
    })
  });

  let write = () => writer.write(response, {
    onTerminal, maxBodyBytes, declineRequestBody, skipRequestDrain
  });
  if (timing)
    timing.time('responseMs', write);
  else
    write();
}

function safeProtocolResponseSnapshot(req, res) {
  let status = res.headersSent ? res.statusCode : null;
  let headers = res.headersSent ? res.getHeaders() : {};
  let setCookie = headers['set-cookie'];
  let cookies = (Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [])
    .map(value => String(value).split(';', 1)[0])
    .map(pair => pair.slice(0, pair.indexOf('=')))
    .filter(Boolean)
    .sort();
  let noBody = status === null || req.method.toUpperCase() === 'HEAD' ||
    [204, 205, 304].includes(status);

  return {
    status,
    headers: Object.keys(headers).map(name => name.toLowerCase()).sort(),
    cookies,
    redirected: Boolean(headers.location) && status >= 300 && status < 400,
    body: noBody ? 'empty' : 'opaque'
  };
}

function createResponseTerminalObserver({
  logger,
  replay,
  request,
  requestId,
  route,
  timing,
  finishDatabase,
  response
}) {
  return async kind => {
    let finished = kind === 'finished';
    let event = {
      requestId,
      request: safeRequestSnapshot(request, route?.path),
      response: response(),
      route,
      terminal: true,
      timings: timing?.snapshot(finished ? 'finishMs' : 'closeMs')
    };
    let database = finishDatabase?.();
    if (database) event.database = database;
    logRuntimeEvent(logger, finished ? 'info' : 'warn', `http.response.${kind}`, event);
    await replay?.emit({ ...event, type: `response.${kind}` });
  };
}

async function emitObserved(observability, replay, createEvent) {
  if (!observability.enabled || !replay)
    return;

  await replay.emit(createEvent());
}

async function reportRequestError(appContract, {
  baseRequest,
  error,
  logger,
  response,
  route,
  handled = false,
  phase = 'request',
  reportedErrors
}) {
  let phases = reportedErrors?.get(error);
  if (phases?.has(phase))
    return;
  phases ??= new Set();
  phases.add(phase);
  reportedErrors?.set(error, phases);
  try {
    logger.error('request.failed', {
      error: safeErrorSnapshot(error),
      ...(handled ? { handled: true } : {}),
      method: baseRequest?.method,
      path: route?.path
    });
  } catch {
    // Error reporting must never prevent Cricket from sending the response.
  }

  if (!appContract.onError)
    return;

  try {
    await appContract.onError(error, {
      request: baseRequest,
      response,
      logger,
      route,
      handled,
      phase
    });
  } catch (onErrorFailure) {
    try {
      logger.error('request.error_handler_failed', {
        error: safeErrorSnapshot(onErrorFailure),
        originalError: safeErrorSnapshot(error),
        method: baseRequest?.method,
        path: route?.path
      });
    } catch {
      // Keep the original response path intact.
    }
  }
}

function createRuntimeHandler({
  appContract,
  lifecycle,
  logger,
  observability,
  routes,
  setup,
  services,
  middleware,
  protocolHosts,
  requests,
  databaseObservation,
  fetchShutdownSignal
}) {
  let closingConnections = new WeakMap();

  function createFetchAbortState(req, res) {
    let controller = new AbortController();
    let abort = reason => {
      if (!controller.signal.aborted) controller.abort(reason);
    };
    let onRequestAbort = () => abort(new Error('HTTP request was aborted'));
    let onResponseClose = () => {
      if (!res.writableFinished) abort(new Error('HTTP response was closed'));
    };
    let onShutdown = () => abort(fetchShutdownSignal.reason ?? new Error('Cricket runtime is shutting down'));
    req.once('aborted', onRequestAbort);
    req.once('error', onRequestAbort);
    res.once('close', onResponseClose);
    fetchShutdownSignal.addEventListener('abort', onShutdown, { once: true });
    if (req.aborted || res.destroyed) onRequestAbort();
    return {
      signal: controller.signal,
      dispose() {
        req.off('aborted', onRequestAbort);
        req.off('error', onRequestAbort);
        res.off('close', onResponseClose);
        fetchShutdownSignal.removeEventListener('abort', onShutdown);
      }
    };
  }

  function markConnectionClosing(req) {
    if (req.socket)
      closingConnections.set(req.socket, req);
  }

  function connectionWillClose(req, res) {
    let connection = String(req.headers?.connection ?? '')
      .split(',')
      .map(value => value.trim().toLowerCase());
    return !res.shouldKeepAlive || connection.includes('close');
  }

  async function execute(req, res, writer, completionContext, {
    expectContinue = false,
    unsupportedExpectation = false
  }) {
    let baseRequest;
    let continued = false;
    let replay;
    let timing = createTimingRecorder();
    let requestId;
    let requestLogger = logger;
    let trace = createNoopTrace();
    let observedRequest;
    let defaultResponseHeaders = Object.freeze({});
    let policyRequest;
    let route;
    let routeEndpoint;
    let apiVersionNegotiation;
    let skipFetchRequestDrain = false;

    async function reportFailure(error, response, handled = false) {
      await reportRequestError(appContract, {
        baseRequest,
        error,
        logger: requestLogger,
        response,
        route,
        handled,
        reportedErrors: completionContext.reportedErrors
      });

      if (baseRequest && replay) {
        await emitObserved(observability, replay, () => ({
          type: 'request.failed',
          error: safeErrorSnapshot(error),
          ...(handled ? { handled: true } : {}),
          requestId,
          request: safeRequestSnapshot(observedRequest ?? baseRequest, route?.path),
          route
        }));
      }
    }

    function writeResponse(response, observation) {
      let declineRequestBody = expectContinue && !continued;
      if (declineRequestBody) declineContinue();
      response = responseWithDefaultHeaders(response, defaultResponseHeaders);
      writeObservedResponse(writer, response, {
        ...observation,
        finishDatabase: completionContext.finishDatabase,
        maxBodyBytes: maxBodyBytesFor(routeEndpoint),
        declineRequestBody,
        skipRequestDrain: skipFetchRequestDrain
      });
      completionContext.response = response;
    }

    function writeContinue() {
      if (!expectContinue || continued || res.headersSent)
        return;

      continued = true;
      res.writeContinue();
    }

    let continuedDeclined = false;
    function declineContinue() {
      if (!expectContinue || continued)
        return;

      continuedDeclined = true;
      if (!res.headersSent)
        res.setHeader('Connection', 'close');
    }

    try {
      baseRequest = createBaseRequest(req, {
        trustProxy: appContract.trustProxy
      });
      requestId = observability.requestId({
        app: appContract,
        request: baseRequest
      });
      baseRequest = {
        ...baseRequest,
        id: requestId
      };
      policyRequest = frozenPlain(baseRequest);
      observedRequest = baseRequest;
      requestLogger = logger.child({
        requestId
      });
      replay = observability.createReplay({ logger: requestLogger, services });
      Object.assign(completionContext, { baseRequest, logger: requestLogger });
      logRuntimeEvent(requestLogger, 'info', 'http.request.started', {
        request: safeRequestSnapshot(baseRequest)
      });
      await emitObserved(observability, replay, () => ({
        type: 'request.started',
        requestId,
        request: safeRequestSnapshot(baseRequest)
      }));
      if (appContract.responseHeaders)
        defaultResponseHeaders = normalizeHttpResponseHeaders(
          appContract.responseHeaders(policyRequest)
        );
      await assertAllowedHost(policyRequest, appContract.allowedHosts);

      if (unsupportedExpectation) {
        writeResponse(toHttpError(expectationFailed()), {
          logger: requestLogger, replay, request: baseRequest, requestId, timing
        });
        return;
      }

      if (!supportedEndpointMethods.includes(baseRequest.method.toUpperCase())) {
        writeResponse(
          methodNotAllowed(baseRequest, supportedEndpointMethods),
          {
            replay,
            request: baseRequest,
            requestId,
            timing
          }
        );
        return;
      }

      if (appContract.requestPolicy) {
        let response = await appContract.requestPolicy({ request: policyRequest });
        if (response !== undefined) {
          if (!isHttpResponse(response))
            throw new Error('Cricket requestPolicy must return a Cricket response or undefined');
          route = 'request-policy';
          requestLogger = requestLogger.child({ route });
          Object.assign(completionContext, { logger: requestLogger, route });
          response = responseWithDefaultHeaders(response, defaultResponseHeaders);
          let error = getResponseError(response);
          if (error !== undefined)
            await reportFailure(error, response, true);
          writeResponse(response, {
            logger: requestLogger,
            replay,
            request: baseRequest,
            requestId,
            route,
            timing
          });
          return;
        }
      }

      if (baseRequest.method.toUpperCase() === 'OPTIONS' && baseRequest.path === '*') {
        writeResponse(optionsResponse(supportedEndpointMethods), {
          replay,
          request: baseRequest,
          requestId,
          timing
        });
        return;
      }

      let protocolHost = protocolHosts.find(({ definition }) =>
        definition.matches(baseRequest)
      );
      if (protocolHost) {
        route = `protocol:${protocolHost.name}`;
        requestLogger = requestLogger.child({ route });
        Object.assign(completionContext, { logger: requestLogger, route });
        let observeProtocolResponse = true;
        let observeProtocolTerminal = createResponseTerminalObserver({
          logger: requestLogger,
          replay,
          request: baseRequest,
          requestId,
          route,
          timing,
          finishDatabase: completionContext.finishDatabase,
          response: () => safeProtocolResponseSnapshot(req, res)
        });
        writer.observeTerminal(kind => observeProtocolResponse
          ? observeProtocolTerminal(kind)
          : undefined);
        try {
          await protocolHost.definition.handle({
            req, res, request: baseRequest, logger: requestLogger,
            responseHeaders: defaultResponseHeaders,
            continueRequest: writeContinue,
            declineRequestBody: declineContinue
          });
        } catch (error) {
          if (!res.headersSent && !res.writableEnded) {
            observeProtocolResponse = false;
            throw error;
          }
          completionContext.response = respond(
            Number.isInteger(res.statusCode) && res.statusCode >= 200 ? res.statusCode : 500
          );
          await reportRequestError(appContract, {
            baseRequest,
            error,
            logger: requestLogger,
            response: completionContext.response,
            route,
            handled: Number(error.status) < 500,
            phase: 'protocol',
            reportedErrors: completionContext.reportedErrors
          });
        }
        if (expectContinue && !continued) {
          if (!continuedDeclined) declineContinue();
        } else if (!req.complete && !req.destroyed) {
          await writer.drainRequest(maxBodyBytesFor(undefined));
        }
        completionContext.response = respond(
          Number.isInteger(res.statusCode) && res.statusCode >= 200 ? res.statusCode : 200
        );
        return;
      }

      trace = createTrace({
        logger: requestLogger,
        replay,
        requestId,
        startedAt: timing.startedAt
      });
      let context = baseContextFor({
        lifecycle,
        logger: requestLogger,
        services,
        setup,
        trace
      });
      let requestContext = {
        app: appContract,
        context,
        logger: requestLogger,
        request: baseRequest,
        services,
        trace
      };
      let finalHandler = async nextRequestContext => {
        observedRequest = nextRequestContext.request;
        let match = await timing.time('routeMatchMs', () =>
          matchRoute(routes, nextRequestContext.request)
        );

        if (match) {
          let matchedRequest = withMatchedParams(nextRequestContext.request, match);
          observedRequest = matchedRequest;
          routeEndpoint = endpointWithRequestBodyLimits(
            match.endpoint,
            appContract.requestBodyLimits
          );
          route = routeIdentityFor(routeEndpoint);
          apiVersionNegotiation = resolveEndpointApiVersion(routeEndpoint, matchedRequest);
          let versionMetadata = apiVersionLogMetadata(apiVersionNegotiation);
          let routeLogger = requestLogger.child({
            route,
            ...versionMetadata
          });
          let routeTrace = trace.child({
            route,
            ...versionMetadata
          });
          requestLogger = routeLogger;
          Object.assign(completionContext, { logger: routeLogger, route });
          if (apiVersionNegotiation)
            logRuntimeEvent(routeLogger, 'info', 'http.api_version.resolved', versionMetadata);
          logRuntimeEvent(routeLogger, 'info', 'http.route.matched', {
            request: safeRequestSnapshot(matchedRequest, route.path),
            route,
            ...versionMetadata,
            ...deprecationMetadata(routeEndpoint)
          });
          await emitObserved(observability, replay, () => ({
            type: 'route.matched',
            requestId,
            request: safeRequestSnapshot(matchedRequest, route.path),
            route,
            ...versionMetadata,
            ...deprecationMetadata(routeEndpoint)
          }));
          let matchedRequestContext = {
            ...nextRequestContext,
            context: {
              ...nextRequestContext.context,
              logger: routeLogger,
              trace: routeTrace
            },
            logger: routeLogger,
            trace: routeTrace
          };
          let requestContextForMatchedRequest = await timing.time('contextMs', () =>
            resolveRequestContext(appContract, matchedRequestContext, {
              request: matchedRequest,
              setup
            })
          );

          let contextAfterBeforeBodyRules = await timing.time('beforeBodyRulesMs', () =>
            applyRules(routeEndpoint.beforeBodyRules, {
              ...requestContextForMatchedRequest.context,
              ...(apiVersionNegotiation ? {
                apiVersion: apiVersionNegotiation.version
              } : {}),
              request: requestContextForMatchedRequest.request
            }, { allowResponse: true })
          );
          if (isHttpResponse(contextAfterBeforeBodyRules))
            return applyDeprecationHeaders(contextAfterBeforeBodyRules, routeEndpoint.deprecation);

          if (routeEndpoint.fetch || routeEndpoint.rawBody ||
              !['GET', 'HEAD'].includes(matchedRequest.method.toUpperCase()))
            assertRequestBodySize(matchedRequest, maxBodyBytesFor(routeEndpoint));

          writeContinue();

          if (routeEndpoint.fetch) {
            let abortState = createFetchAbortState(req, res);
            let bridge;
            try {
              bridge = createFetchRequest(req, matchedRequest, {
                maxBodyBytes: maxBodyBytesFor(routeEndpoint),
                signal: abortState.signal
              });
              observedRequest = matchedRequest;
              let response = await routeEndpoint.handleFetch(
                bridge.request,
                matchedRequest,
                contextAfterBeforeBodyRules,
                {
                  timing,
                  onClose: abortState.dispose
                }
              );
              let bodyFailure = bridge.failure();
              if (bodyFailure) {
                response.body?.destroy();
                await response.onClose?.();
                throw bodyFailure;
              }
              skipFetchRequestDrain = bridge.hasBody;
              let responseCleanup = response.onClose;
              return applyDeprecationHeaders(withResponseCleanup(response, async () => {
                try {
                  await responseCleanup?.();
                } finally {
                  bridge.cleanup();
                  abortState.dispose();
                  if (bridge.hasBody && !req.complete && !req.destroyed)
                    req.socket?.destroy();
                }
              }), routeEndpoint.deprecation);
            } catch (error) {
              bridge?.cleanup();
              abortState.dispose();
              throw error;
            }
          }

          let parsedRequest;
          try {
            parsedRequest = await timing.time(
              'bodyMs',
              () => completeRequestBody(
                req,
                requestContextForMatchedRequest.request,
                routeEndpoint
              )
            );
            observedRequest = parsedRequest;

            let response = await routeEndpoint.handle(parsedRequest, contextAfterBeforeBodyRules, {
              apiVersionNegotiation,
              discardResponse: writer.discardResponse,
              timing
            });

            return applyDeprecationHeaders(response, routeEndpoint.deprecation);
          } finally {
            await parsedRequest?.cleanup?.();
          }
        }

        let allowedMethods = await timing.time('routeMatchMs', () =>
          allowedMethodsForPath(routes, nextRequestContext.request)
        );

        if (allowedMethods.length && nextRequestContext.request.method.toUpperCase() === 'OPTIONS')
          return optionsResponse(allowedMethods);

        if (allowedMethods.length)
          return methodNotAllowed(nextRequestContext.request, allowedMethods);

        let requestContextForRequest = await timing.time('contextMs', () =>
          resolveRequestContext(appContract, nextRequestContext, {
            setup
          })
        );
        observedRequest = requestContextForRequest.request;

        if (appContract.fallback)
          return await timing.time('fallbackMs', () =>
            appContract.fallback(requestContextForRequest)
          );

        return defaultNotFound(requestContextForRequest.request);
      };
      let result = await composeMiddleware(middleware, finalHandler, timing)(requestContext);
      let response = resolveHttpResponse(result);
      response = applyApiVersionHeaders(response, routeEndpoint, apiVersionNegotiation);
      response = responseWithDefaultHeaders(response, defaultResponseHeaders);

      let error = getResponseError(response);
      if (error !== undefined)
        await reportFailure(error, response, true);

      writeResponse(response, {
        logger: requestLogger,
        replay,
        request: observedRequest,
        requestId,
        route,
        timing
      });
    } catch (error) {
      let response = toHttpError(error);

      response = applyApiVersionHeaders(response, routeEndpoint, apiVersionNegotiation);
      response = responseWithDefaultHeaders(response, defaultResponseHeaders);

      await reportFailure(error, response);

      writeResponse(response, {
        logger: requestLogger,
        replay,
        request: observedRequest ?? baseRequest ?? {},
        requestId,
        route,
        timing
      });
    }
  }

  return function handle(req, res, options = {}) {
    let socket = req.socket;
    let closingRequest = socket && closingConnections.get(socket);
    if (closingRequest && closingRequest !== req) {
      req.pause();
      return;
    }

    if (connectionWillClose(req, res))
      markConnectionClosing(req);

    let writer = createResponseWriter(req, res, {
      onCloseAfterCurrent: () => markConnectionClosing(req)
    });
    let state = databaseObservation?.scope();
    let work = async () => {
      let errors = [];
      let completionContext = {
        logger,
        reportedErrors: new Map(),
        finishDatabase: state && (() => databaseObservation.finish(state))
      };
      try {
        await execute(req, res, writer, completionContext, options);
      } catch (error) {
        errors.push(error);
        res.destroy();
      }

      // Once writing starts, async failures can only be reported and drained.
      try {
        await writer.complete();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length) {
        let error = errors.length === 1 ? errors[0] : new AggregateError(errors, 'Request completion failed');
        await reportRequestError(appContract, { ...completionContext, error, phase: 'response' });
        throw error;
      }
    };
    let execution = requests.run(() => state ? databaseObservation.run(state, work) : work());

    if (execution)
      return execution;

    // Paused requests never enter middleware, handlers, or the accepted set.
    writer.write(respond(503, {
      error: { code: 'SERVICE_UNAVAILABLE', message: 'The app is not accepting requests.' }
    }), { maxBodyBytes: maxBodyBytesFor(undefined) });
    return writer.complete().catch(error => {
      logRuntimeEvent(logger, 'error', 'http.response.failed', { error: safeErrorSnapshot(error) });
    });
  };
}

/**
 * @guide http Serve HTTP
 *
 * Cricket ships its own HTTP runtime, so there's no Express or Koa to configure. Export your app from `api/index.js` and start it with `startCricketApp`.
 *
 * ```js
 * await startCricketApp(app, {
 *   port: process.env.PORT ?? 3000,
 *   main: import.meta.url
 * });
 * ```
 *
 * `main: import.meta.url` starts the server only when you run that file directly. Tests and CLI commands import `app` without opening a port. Once it's listening, the result includes `origin` with the real address, handy when you pass `port: 0`.
 *
 * ## Set things up once
 *
 * `setup` runs when the runtime starts. Use it for clients you want to share, and return a `cleanup` to close them.
 *
 * ```js
 * export let app = defineCricketApp({
 *   baseUrl: import.meta.url,
 *   domains: './domains',
 *   async setup({ db, logger }) {
 *     let mailer = createMailer(process.env.SMTP_URL);
 *
 *     return {
 *       dependencies: { mailer },
 *       cleanup: () => mailer.close()
 *     };
 *   }
 * });
 * ```
 *
 * Domain services get `dependencies` when they're created, so `createProjectsService({ db, mailer })` just works. Setup doesn't run when the CLI imports your app, so `inspect` and `docs` never connect to anything.
 *
 * ## Add middleware
 *
 * Middleware wraps every request. It gets the request context and a `next` function. Here's the one from the [example app](../examples/projects/):
 *
 * <!-- example examples/projects/api/middleware/read-user.js api/middleware/read-user.js -->
 *
 * Use middleware for edge work like reading credentials, CORS, and request IDs. Product decisions belong in [rules](guide.md#define-route-contracts).
 *
 * ## Shared headers and early answers
 *
 * `responseHeaders` adds default headers to every response. `requestPolicy` can answer a request before middleware runs, which is great for CORS preflight. Return nothing to carry on.
 *
 * ```js
 * let trustedOrigins = new Set(['https://console.example.com']);
 *
 * export let app = defineCricketApp({
 *   domains: './domains',
 *   responseHeaders() {
 *     return { 'X-Content-Type-Options': 'nosniff' };
 *   },
 *   requestPolicy({ request }) {
 *     let origin = request.headers.origin;
 *     if (request.method === 'OPTIONS' && trustedOrigins.has(origin))
 *       return withHeaders(respond(204), {
 *         'Access-Control-Allow-Origin': origin,
 *         'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
 *         Vary: 'Origin'
 *       });
 *   }
 * });
 * ```
 *
 * Headers you set on a response win over these defaults.
 *
 * ## Accept uploads
 *
 * Turn on `multipart` and set limits that fit the upload. Files stream to temp files and show up as `request.files`. Cricket deletes them once your handler finishes.
 *
 * ```js
 * let upload = defineEndpoint({
 *   method: 'post',
 *   path: '/uploads',
 *   beforeBodyRules: [requireUser],
 *   multipart: {
 *     maxBytes: 50 * 1024 * 1024,
 *     maxFiles: 10,
 *     maxFileBytes: 50 * 1024 * 1024,
 *     maxFields: 50
 *   },
 *   handler({ request }) {
 *     return created({
 *       files: request.files.map(file => ({ name: file.originalName, size: file.size }))
 *     });
 *   }
 * });
 * ```
 *
 * `beforeBodyRules` run before Cricket reads the body. Return a Cricket response from a rule to end the request without reading the body first. When a limit comes from config, set it on the app with `requestBodyLimits`, keyed by the route's operation ID. Need the exact bytes, like for webhook signatures? Use `rawBody` instead.
 *
 * URL-encoded forms have their own field limit. Cricket accepts up to 1,000 fields by default, counting each repeated value. Set `maxFormFields` on an endpoint when it needs a different limit. A form that exceeds it gets a 413. Request byte limits must be positive safe integers, including `rawBody.maxBytes` and `multipart.maxBytes`.
 *
 * ## Use a Fetch handler
 *
 * Got a library that already speaks web-standard `Request` and `Response`? Give the route a `fetch` function. Cricket still matches the route and runs rules, then hands you a real `Request`.
 *
 * <!-- example examples/fetch-endpoint.js -->
 *
 * Fetch routes declare their statuses and content types in `fetchResponses`. Cricket checks those without buffering the body. Use a normal handler for parsed bodies, raw bodies, multipart uploads, and endpoint API versions.
 * The Fetch request uses the validated host and omits forwarding headers. Use `context.request.clientIp` and the other normalized proxy facts for access checks.
 *
 * ## Run behind a proxy
 *
 * Cricket ignores `X-Forwarded-*` headers by default. If a proxy you control sits in front of the app, list its addresses.
 *
 * <!-- example examples/trusted-proxy.js -->
 *
 * Only listed peers can set the client IP, host, or protocol. Use your real proxy addresses, and have the proxy overwrite forwarded headers rather than pass them through.
 *
 * Set `allowedHosts` to the hostnames your app serves. A list must contain at least one host, RegExp, or predicate. Cricket awaits predicates and accepts the host when one returns `true`. Keep the backend listener private and set request size, rate, and timeout limits at the proxy. Use your configured public origin for links sent to users.
 *
 * ## Shut down cleanly
 *
 * Call `stop(signal)` on the started server. Cricket stops taking new requests, runs your `onShutdown` hook, waits for in-flight requests and streams to finish, then runs `cleanup` and closes the database.
 *
 * Need to pause traffic for a moment, like while you reset state? `runtime.requests.pause()` holds new requests with a 503 until you resume.
 *
 * <!-- example examples/request-pause.js -->
 */
/**
 * Create a Cricket runtime from an app contract.
 *
 * Resolves domains, sets up services, compiles middleware and routes, and returns
 * a ready-to-use HTTP handler. This is where all app config becomes concrete.
 *
 * @param {object} cricketApp - App contract from defineCricketApp().
 * @param {object} [options]
 * @param {string|URL} [options.baseUrl] - Module URL for resolving relative domain paths.
 * @param {object} [options.logger] - App logger for the runtime.
 * @returns {Promise<{
 *   app: Function,
 *   contract: object,
 *   dependencies: object,
 *   handle: Function,
 *   lifecycle: object,
 *   logger: object,
 *   observability: object,
 *   requests: { pause: Function },
 *   services: object,
 *   cleanup: Function
 * }>} Runtime object with handler and context.
 */
export async function createCricketRuntime(cricketApp, {
  baseUrl,
  logger: runtimeLogger
} = {}) {
  let lifecycleController = createRuntimeLifecycle();
  let requests = createRequestTracker();
  let fetchShutdownController = new AbortController();
  let { lifecycle } = lifecycleController;
  let appContract = await resolveCricketApp(cricketApp, {
    baseUrl
  });
  let logger = resolveLogger(runtimeLogger ?? appContract.logger, {
    service: appContract.name ?? 'Cricket app'
  });
  let observability = normalizeObservability(appContract.observability, {
    logger
  });
  let db = appContract.database
    ? createDatabaseConnection(appContract.database, {
      baseUrl: appContract.baseUrl
    })
    : undefined;
  let databaseObservation;
  let setup;
  let setupResult;

  try {
    databaseObservation = createDatabaseObservation(db,
      observability.enabled ? appContract.observability?.database : undefined);
    setupResult = appContract.setup ? await appContract.setup({
          app: appContract,
          db,
          lifecycle,
          logger,
          trace: createNoopTrace()
        }) : undefined;
    setup = setupDependenciesFor(normalizeSetupResult(setupResult), db);
    setup = setupWithLifecycleCleanup(setup, {
      lifecycleController,
      requests,
      fetchShutdownController,
      closeObservability: observability.close
    });
  } catch (error) {
    let errors = [error];
    try {
      let protocolHosts = Array.isArray(setupResult?.protocolHosts)
        ? [...new Set(setupResult.protocolHosts.filter(host => protocolHostDefinition(host)))]
        : [];
      await cleanupRuntime(
        typeof setupResult?.cleanup === 'function' ? setupResult.cleanup : undefined,
        db,
        protocolHosts
      );
    } catch (cleanupError) {
      errors.push(cleanupError);
    } finally {
      lifecycleController.stopped();
    }
    throwFailures(errors, 'Runtime setup failed');
  }

  try {
    let domainServices = createServices(appContract.domains, {
      ...setup.dependencies,
      lifecycle,
      logger
    });
    let defaultServices = {
      ...domainServices,
      ...setup.services
    };
    let services = defaultServices;

    if (typeof appContract.services === 'function') {
      services = await appContract.services({
        app: appContract,
        dependencies: setup.dependencies,
        domainServices,
        lifecycle,
        logger,
        services: defaultServices
      });
    } else if (appContract.services) {
      services = appContract.services;
    }

    services = bindPluginServices(appContract.plugins, services);

    let runtimeBag = {
      app: appContract,
      dependencies: setup.dependencies,
      domainServices,
      lifecycle,
      logger,
      services
    };
    let protocolHosts = setup.protocolHosts.map(host => ({
      definition: protocolHostDefinition(host),
      name: protocolHostDefinition(host).name
    }));
    let middleware = await resolveMiddleware(appContract.middleware, runtimeBag);
    let prefixedEndpoints = appContract.endpoints.map(endpoint =>
      endpointWithPrefix(endpoint, appContract.prefix)
    );
    let routes = prepareRoutes(prefixedEndpoints);
    for (let host of setup.protocolHosts) {
      for (let route of routes) {
        if (protocolHostOverlapsEndpoint(host, route.endpoint.path))
          throw new Error(`Protocol host ${protocolHostDefinition(host).name} overlaps endpoint route ${route.method} ${route.endpoint.path}`);
      }
    }
    let handle = createRuntimeHandler({
      appContract,
      lifecycle,
      logger,
      observability,
      routes,
      setup,
      services,
      middleware,
      protocolHosts,
      requests,
      databaseObservation,
      fetchShutdownSignal: fetchShutdownController.signal
    });
    let app = Object.assign(handle, {
      handle,
      listen(...args) {
        let server = createNodeServer(handle, logger);
        return server.listen(...args);
      }
    });
    let runtime = {
      app,
      contract: appContract,
      databaseObservation,
      dependencies: setup.dependencies,
      handle,
      lifecycle,
      logger,
      observability,
      requests: requests.requests,
      services,
      cleanup: setup.cleanup
    };

    Object.defineProperty(runtime, lifecycleControllerKey, {
      value: { ...lifecycleController, requests, fetchShutdownController }
    });
    lifecycleController.ready();

    return runtime;
  } catch (error) {
    let errors = [error];
    try {
      await setup.cleanup();
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    throwFailures(errors, 'Runtime setup failed');
  }
}

/**
 * Start a Cricket app as a standalone HTTP server.
 *
 * Creates the runtime and starts listening on the specified port. Only runs when
 * the module is the main entrypoint (checked via `main` parameter).
 * Resolves after binding succeeds. `origin` uses the bound port, including port 0.
 * `stop()` closes admission, runs onShutdown, drains accepted requests, then
 * releases dependencies. Hooks must stop producers and end long-lived streams.
 *
 * @param {object} cricketApp - App contract from defineCricketApp().
 * @param {object} [options]
 * @param {number} [options.port=3000] - Port to listen on.
 * @param {string} [options.host] - Host to bind to (defaults to all interfaces).
 * @param {string|URL} [options.main] - Module URL to check if this is the main module.
 * @param {object} [options.logger] - App logger for the runtime.
 * @returns {Promise<{
 *   app: Function,
 *   contract: object,
 *   dependencies: object,
 *   handle: Function,
 *   lifecycle: object,
 *   logger: object,
 *   server: object,
 *   origin: string,
 *   requests: { pause: Function },
 *   services: object,
 *   cleanup: Function,
 *   stop: Function
 * }|undefined>} Running app or undefined if not main module.
 */
export async function startCricketApp(cricketApp, {
  port = 3000,
  host,
  main,
  logger
} = {}) {
  if (main && !isMainModule(main))
    return undefined;

  let runtime = await createCricketRuntime(cricketApp, {
    baseUrl: main,
    logger
  });
  let server;
  try {
    server = await listen(runtime.app, { port, host });
  } catch (error) {
    let errors = [error];
    try {
      await runtime.cleanup();
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    throwFailures(errors, 'Server startup failed');
  }
  let origin = serverOrigin(server);
  logRuntimeEvent(runtime.logger, 'info', 'server.started', {
    app: runtime.contract.name ?? 'Cricket app',
    port: server.address().port,
    url: origin
  });
  let stopping;

  function stop(signal, {
    closeConnections = 'idle'
  } = {}) {
    if (stopping) return stopping;
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    let controller = runtime[lifecycleControllerKey];
    controller.requests.stop();
    controller.shuttingDown(signal);
    if (!controller.fetchShutdownController.signal.aborted)
      controller.fetchShutdownController.abort(new Error('Cricket runtime is shutting down'));
    let closing = closeServer(server, { closeConnections });
    stopping = Promise.resolve().then(async () => {
      let errors = [];
      for (let cleanup of [
        () => runtime.contract.onShutdown?.({ signal, ...runtime }),
        controller.requests.idle,
        () => {
          server.closeIdleConnections();
          return closing;
        },
        runtime.cleanup
      ]) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      throwFailures(errors, 'Server shutdown failed');
    });
    return stopping;
  }

  let shutdown = async signal => {
    try {
      await stop(signal);
      process.exit(0);
    } catch (error) {
      logRuntimeEvent(runtime.logger, 'error', 'server.shutdown.failed', { error: safeErrorSnapshot(error) });
      process.exit(1);
    }
  };
  let onSigint = () => {
    void shutdown('SIGINT');
  };
  let onSigterm = () => {
    void shutdown('SIGTERM');
  };

  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  return {
    ...runtime,
    origin,
    server,
    stop
  };
}
