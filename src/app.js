import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  collectEndpoints,
  collectJobs,
  collectMachines,
  collectModels,
  loadDomains
} from './domain.js';
import { flattenRoutes } from './http/router.js';
import { normalizeTrustProxy } from './http/proxy.js';
import { collectApiVersionFamilies } from './api-version.js';
import { frozenPlain } from './immutable.js';
import { operationIdFor } from './route-identity.js';
import { assertKnownOptions } from './options.js';
import { normalizeDatabaseConfig } from './persistence/database.js';
import { isCricketPlugin } from './plugin.js';

let appOptionKeys = new Set([
  'allowedHosts',
  'architecture',
  'baseUrl',
  'context',
  'database',
  'description',
  'domains',
  'endpoints',
  'fallback',
  'jobs',
  'logger',
  'middleware',
  'models',
  'name',
  'observability',
  'onError',
  'onShutdown',
  'plugins',
  'prefix',
  'authMethods',
  'requestPolicy',
  'requestBodyLimits',
  'responseHeaders',
  'services',
  'setup',
  'trustProxy',
  'version'
]);

let appArchitectures = new Set([
  'domains',
  'manual'
]);
let definedAppContract = Symbol('Cricket defined app contract');

function validateDomainSource(domains) {
  if (Array.isArray(domains) || domains instanceof URL)
    return;

  if (typeof domains === 'string' && domains.trim())
    return;

  throw new Error('defineCricketApp domains must be a path, URL, or array of inline domains.');
}

function normalizeRequestBodyLimits(requestBodyLimits) {
  if (requestBodyLimits === undefined)
    return undefined;
  if (!requestBodyLimits || typeof requestBodyLimits !== 'object' ||
      Array.isArray(requestBodyLimits) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(requestBodyLimits)))
    throw new Error('defineCricketApp requestBodyLimits must be a plain operation ID map');

  let normalized = Object.create(null);
  for (let [operationId, limits] of Object.entries(requestBodyLimits)) {
    if (!operationId.trim())
      throw new Error('defineCricketApp requestBodyLimits keys must be non-empty operation IDs');
    if (!limits || typeof limits !== 'object' || Array.isArray(limits) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(limits)))
      throw new Error(`defineCricketApp requestBodyLimits.${operationId} must be a plain object`);
    let unknownKeys = Object.keys(limits).filter(key =>
      !['maxBytes', 'maxFileBytes'].includes(key)
    );
    if (unknownKeys.length)
      throw new Error(
        `defineCricketApp requestBodyLimits.${operationId} has unsupported keys: ${unknownKeys.join(', ')}`
      );
    for (let [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 1)
        throw new Error(
          `defineCricketApp requestBodyLimits.${operationId}.${name} must be a positive safe integer`
        );
    }
    if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1)
      throw new Error(
        `defineCricketApp requestBodyLimits.${operationId}.maxBytes must be a positive safe integer`
      );
    normalized[operationId] = limits;
  }
  return frozenPlain(normalized);
}

function validateResolvedRequestBodyLimits(requestBodyLimits, endpoints) {
  if (!requestBodyLimits)
    return;

  let operations = new Map();
  for (let endpoint of endpoints) {
    let operationId = operationIdFor(endpoint);
    if (operations.has(operationId) && Object.hasOwn(requestBodyLimits, operationId))
      throw new Error(
        `defineCricketApp requestBodyLimits.${operationId} requires a unique operation ID`
      );
    operations.set(operationId, endpoint);
  }
  for (let operationId of Object.keys(requestBodyLimits)) {
    let endpoint = operations.get(operationId);
    if (!endpoint)
      throw new Error(
        `defineCricketApp requestBodyLimits references unknown operation ID ${operationId}`
      );
    if (endpoint.fetch || endpoint.rawBody || !endpoint.multipart)
      throw new Error(
        `defineCricketApp requestBodyLimits.${operationId} requires a parsed multipart endpoint`
      );
  }
}

function architectureFor(options) {
  let architecture = options.architecture ?? 'domains';

  if (!appArchitectures.has(architecture))
    throw new Error(`defineCricketApp architecture must be one of: ${[...appArchitectures].join(', ')}`);

  if (architecture === 'manual') {
    if (Object.hasOwn(options, 'plugins'))
      throw new Error('defineCricketApp manual architecture cannot configure plugins. Plugins contribute domains, so use architecture: \'domains\'.');

    if (Object.hasOwn(options, 'domains'))
      throw new Error('defineCricketApp manual architecture cannot configure domains. Remove architecture: \'manual\' after the app has migrated to domains.');

    return architecture;
  }

  if (!Object.hasOwn(options, 'domains'))
    throw new Error('defineCricketApp requires domains. Configure domains: \'./domains\', or use architecture: \'manual\' only as a temporary migration escape hatch.');

  validateDomainSource(options.domains);

  let directContracts = ['endpoints', 'jobs', 'models'].filter(key => Object.hasOwn(options, key));

  if (directContracts.length > 0)
    throw new Error(`defineCricketApp domain architecture cannot register ${directContracts.join(', ')} directly. Export those contracts from domain files, or use architecture: 'manual' only as a temporary migration escape hatch.`);

  return architecture;
}

function stableList(value) {
  return Array.isArray(value) ? Object.freeze([...value]) : value;
}

function freezeAppContract(contract) {
  let stable = {
    ...contract
  };

  for (let key of [
    'allowedHosts',
    'domains',
    'endpoints',
    'jobs',
    'machines',
    'middleware',
    'models',
    'plugins'
  ]) {
    if (Object.hasOwn(stable, key))
      stable[key] = stableList(stable[key]);
  }

  if (Object.hasOwn(stable, 'authMethods'))
    stable.authMethods = frozenPlain(stable.authMethods);

  stable[definedAppContract] = Object.freeze({
    allowedHosts: stable.allowedHosts,
    architecture: stable.architecture,
    domains: stable.domains,
    endpoints: stable.endpoints,
    jobs: stable.jobs,
    machines: stable.machines,
    models: stable.models,
    plugins: stable.plugins,
    trustProxy: stable.trustProxy,
    requestBodyLimits: stable.requestBodyLimits,
    requestPolicy: stable.requestPolicy,
    responseHeaders: stable.responseHeaders
  });

  return Object.freeze(stable);
}

function definedAppFor(app) {
  let definition = app?.[definedAppContract];

  if (!definition)
    return defineCricketApp(app);

  let replacedContracts = [
    'allowedHosts',
    'architecture',
    'domains',
    'endpoints',
    'jobs',
    'machines',
    'models',
    'plugins',
    'trustProxy',
    'requestBodyLimits',
    'requestPolicy',
    'responseHeaders'
  ].filter(key => app[key] !== definition[key]);

  if (replacedContracts.length > 0)
    throw new Error(`Composed Cricket apps cannot replace ${replacedContracts.join(', ')}. Define a new app contract instead.`);

  return app;
}

function hasLoadedDomains(domains) {
  return Array.isArray(domains) && domains.every(domain =>
    domain && typeof domain === 'object' && domain.name
  );
}

function validatePlugins(plugins) {
  if (!Array.isArray(plugins))
    throw new Error('defineCricketApp plugins must be an array of defineCricketPlugin descriptors.');

  let names = new Set();
  let serviceMethods = new Map();

  for (let plugin of plugins) {
    if (!isCricketPlugin(plugin))
      throw new Error('defineCricketApp plugins must contain defineCricketPlugin descriptors.');

    if (names.has(plugin.name))
      throw new Error(`defineCricketApp has duplicate plugin name ${plugin.name}.`);

    names.add(plugin.name);

    for (let [serviceName, methods] of Object.entries(plugin.schema?.services ?? {})) {
      let methodsForService = serviceMethods.get(serviceName) ?? new Map();

      for (let methodName of Object.keys(methods)) {
        if (methodsForService.has(methodName))
          throw new Error(`Cricket plugins ${methodsForService.get(methodName)} and ${plugin.name} both define a schema for services.${serviceName}.${methodName}.`);

        methodsForService.set(methodName, plugin.name);
      }

      serviceMethods.set(serviceName, methodsForService);
    }
  }
}

function validateResolvedDomains(domains) {
  let names = new Set();

  for (let domain of domains) {
    if (!domain?.name)
      continue;

    if (names.has(domain.name))
      throw new Error(`Cricket app has duplicate resolved domain name ${domain.name}.`);

    names.add(domain.name);
  }
}

/**
 * @guide getting-started Your first route
 *
 * Let's get a route running. You'll need Node 24.22.3 or newer in the 24.x line, or Node 26.13.1 or newer, plus pnpm.
 *
 * ## Install Cricket
 *
 * Run this in an empty folder. Already have a `package.json`? Skip `pnpm init` and set `"type": "module"` in it.
 *
 * <!-- quickstart install -->
 *
 * ## Add a route
 *
 * Save this as `api.js`.
 *
 * <!-- example examples/docs-start.js api.js -->
 *
 * `defineEndpoint` is the contract. It says this route takes a `name` param and returns a `message`. Cricket checks both sides, so the handler only ever sees good input.
 *
 * ## Try it
 *
 * Start the server.
 *
 * ```sh
 * node api.js
 * ```
 *
 * Then hit it from a second terminal.
 *
 * ```sh
 * curl http://localhost:3000/hello/Cricket
 * ```
 *
 * You should see `{"message":"Hey, Cricket!"}`. That's it, you've got a Cricket API!
 *
 * The `main: import.meta.url` option means the server only starts when you run this file directly. Tests and CLI commands can import `app` without opening a port.
 *
 * ## Next up
 *
 * One file gets crowded fast. [Organize your app](guide.md#organize-your-app) into domains, then [write a test](guide.md#test-your-api) for your route.
 */
/**
 * Define the Cricket app contract that CLIs, docs generation, and runtimes all
 * consume. This is intentionally plain data plus setup/context functions.
 *
 * @param {object} options - App contract options.
 * @param {'domains'|'manual'} [options.architecture='domains'] - Manual is a migration escape hatch.
 * @param {string|URL|object[]} [options.domains] - Domain root or inline domains. Required unless architecture is manual.
 * @param {object[]} [options.plugins=[]] - Explicit `defineCricketPlugin` descriptors contributing domains.
 * @param {string|RegExp|Function|Array<string|RegExp|Function>} [options.allowedHosts]
 *   Accepted request hosts. Functions may be async and must return true to allow a host.
 * @param {Function|object} [options.observability] - Awaited observers or a configuration object.
 * @param {Function} [options.observability.export] - Send individual events through a bounded background queue.
 * @param {boolean|object} [options.observability.database] - Enable query and pool timings for the runtime's Knex connection.
 * @param {(request: object) => object} [options.responseHeaders]
 *   Default headers for normalized requests.
 * @param {(input: {request: object}) => object|undefined} [options.requestPolicy]
 *   Early response policy.
 * @param {Record<string, {maxBytes: number, maxFileBytes?: number}>} [options.requestBodyLimits]
 *   Runtime request byte limits keyed by multipart endpoint operation ID.
 * @returns {object} Normalized Cricket app contract.
 */
export function defineCricketApp(options = {}) {
  assertKnownOptions(options, appOptionKeys, 'defineCricketApp');
  if (options.onError !== undefined && typeof options.onError !== 'function')
    throw new Error('defineCricketApp onError must be a function');
  if (options.requestPolicy !== undefined && typeof options.requestPolicy !== 'function')
    throw new Error('defineCricketApp requestPolicy must be a function');
  if (options.responseHeaders !== undefined && typeof options.responseHeaders !== 'function')
    throw new Error('defineCricketApp responseHeaders must be a function');
  let requestBodyLimits = normalizeRequestBodyLimits(options.requestBodyLimits);

  let architecture = architectureFor(options);
  let domains = options.domains ?? [];
  let plugins = options.plugins ?? [];
  validatePlugins(plugins);
  let loadedDomains = hasLoadedDomains(domains);
  let hasExplicitEndpoints = Object.hasOwn(options, 'endpoints');
  let hasExplicitJobs = Object.hasOwn(options, 'jobs');
  let hasExplicitModels = Object.hasOwn(options, 'models');
  let compositionDomains = loadedDomains
    ? [...domains, ...plugins.flatMap(plugin => plugin.domains)]
    : undefined;
  let collectedDomains = compositionDomains ? {
    endpoints: collectEndpoints(compositionDomains),
    jobs: collectJobs(compositionDomains),
    machines: collectMachines(compositionDomains),
    models: collectModels(compositionDomains)
  } : {};
  let endpoints = hasExplicitEndpoints ? options.endpoints : collectedDomains.endpoints;
  let jobs = hasExplicitJobs ? options.jobs : collectedDomains.jobs;
  let machines = collectedDomains.machines;
  let models = hasExplicitModels ? options.models : collectedDomains.models;
  let allowedHosts = options.allowedHosts;
  if (allowedHosts !== undefined) {
    let hosts = Array.isArray(allowedHosts) ? allowedHosts : [allowedHosts];
    if (!hosts.length || !Array.from(hosts).every(host =>
      (typeof host === 'string' && host.trim() !== '') ||
      typeof host === 'function' || host instanceof RegExp
    ))
      throw new Error('defineCricketApp allowedHosts must contain at least one hostname, RegExp, or predicate');
  }
  let prefix = options.prefix ?? '';
  let trustProxy = normalizeTrustProxy(options.trustProxy);
  let middleware = options.middleware ?? [];
  let database = normalizeDatabaseConfig(options.database);

  if (endpoints !== undefined)
    collectApiVersionFamilies(flattenRoutes(endpoints));

  let contract = freezeAppContract({
    ...options,
    architecture,
    domains,
    plugins,
    allowedHosts,
    ...(database === undefined ? {} : { database }),
    prefix,
    trustProxy,
    middleware,
    ...(requestBodyLimits === undefined ? {} : { requestBodyLimits }),
    ...(endpoints === undefined ? {} : { endpoints }),
    ...(jobs === undefined ? {} : { jobs }),
    ...(machines === undefined ? {} : { machines }),
    ...(models === undefined ? {} : { models })
  });

  return contract;
}

/**
 * Resolve a Cricket app contract into loaded domains, endpoints, and models.
 *
 * @param {object} app - App returned by {@link defineCricketApp}.
 * @param {object} [options]
 * @param {string|URL} [options.baseUrl] - Module URL used to resolve relative domain paths.
 * @returns {Promise<object>} App contract with concrete domain, endpoint, and model arrays.
 */
export async function resolveCricketApp(app, {
  baseUrl
} = {}) {
  let definedApp = definedAppFor(app);
  // Resolve the base once so domains, migrations, and anything else relative agree.
  let appBaseUrl = definedApp.baseUrl ?? baseUrl;
  let domains = await loadDomains(definedApp.domains, {
    baseUrl: appBaseUrl
  });
  domains = [...domains, ...definedApp.plugins.flatMap(plugin => plugin.domains)];
  validateResolvedDomains(domains);
  let hasExplicitEndpoints = Object.hasOwn(definedApp, 'endpoints');
  let hasExplicitJobs = Object.hasOwn(definedApp, 'jobs');
  let hasExplicitModels = Object.hasOwn(definedApp, 'models');

  let endpoints = flattenRoutes(hasExplicitEndpoints ? definedApp.endpoints : collectEndpoints(domains));

  validateResolvedRequestBodyLimits(definedApp.requestBodyLimits, endpoints);

  collectApiVersionFamilies(endpoints);

  return freezeAppContract({
    ...definedApp,
    ...(appBaseUrl === undefined ? {} : { baseUrl: appBaseUrl }),
    domains,
    endpoints,
    jobs: hasExplicitJobs ? definedApp.jobs : collectJobs(domains),
    machines: collectMachines(domains),
    models: hasExplicitModels ? definedApp.models : collectModels(domains)
  });
}

/**
 * Check whether an app module is being executed directly by Node.
 *
 * @param {string} moduleUrl - Usually `import.meta.url` from the caller.
 * @param {string[]} [argv=process.argv] - Process argv, injected in tests.
 * @returns {boolean} True when the module is the process entrypoint.
 */
export function isMainModule(moduleUrl, argv = process.argv) {
  if (!argv[1])
    return false;

  return moduleUrl === pathToFileURL(path.resolve(argv[1])).href;
}
