import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

// Discard common SQL literals and comments before hashing the statement shape.
let sqlValues = /--[^\r\n]*|\/\*[\s\S]*?\*\/|\$([a-z_]\w*|)\$[\s\S]*?\$\1\$|'(?:''|\\[\s\S]|[^'\\])*'|\$\d+|\b(?:0x[\da-f]+|\d*\.?\d+(?:e[+-]?\d+)?|true|false|null)\b/gi;
let queryLabels = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/;

function queryIdentity(query) {
  let label = query.queryContext?.queryName;
  let method = typeof query.method === 'string' ? query.method.toLowerCase() : '';
  if (!/^[a-z]{1,20}$/.test(method)) method = 'raw';
  let shape = typeof query.sql === 'string' && query.sql.length <= 8192
    ? query.sql.replace(sqlValues, match => match.startsWith('--') || match.startsWith('/*') ? ' ' : '?')
      .replace(/(?:\?,\s*)+\?/g, '?')
      .replace(/\s+/g, ' ').trim().toLowerCase()
    : method;
  return {
    fingerprint: createHash('sha256').update(shape).digest('hex').slice(0, 16),
    ...(typeof label === 'string' && queryLabels.test(label) ? { name: label } : {}),
    method
  };
}

function numberOption(value, fallback, name, max) {
  let resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0 || resolved > max)
    throw new Error('observability.database.' + name + ' must be an integer from 0 to ' + max);
  return resolved;
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function compareSamples(left, right) {
  return Number(right.outcome === 'error') - Number(left.outcome === 'error')
    || right.durationMs - left.durationMs;
}

export function createDatabaseObservation(db, options) {
  if (!db || options === undefined || options === false) return undefined;
  if (options !== true && (!options || typeof options !== 'object' || Array.isArray(options)))
    throw new Error('observability.database must be a boolean or options object');
  let slowQueryMs = numberOption(options.slowQueryMs, 100, 'slowQueryMs', 600_000);
  let slowPoolMs = numberOption(options.slowPoolMs, 50, 'slowPoolMs', 600_000);
  let maxSamples = numberOption(options.maxSamples, 5, 'maxSamples', 10);
  let context = new AsyncLocalStorage();
  let acquisitions = new Map();
  let pool = db.client.pool;

  function scope() {
    return {
      queryCount: 0,
      failedQueryCount: 0,
      queryMs: 0,
      maxQueryMs: 0,
      poolAcquireCount: 0,
      failedPoolAcquireCount: 0,
      poolWaitMs: 0,
      maxPoolWaitMs: 0,
      pending: new Map(),
      samples: [],
      closed: false
    };
  }

  function retain(scope, kind, ended, durationMs, failed, query) {
    if (maxSamples === 0 || (!failed && durationMs < (kind === 'query' ? slowQueryMs : slowPoolMs)))
      return;
    let sample = {
      kind,
      at: Math.floor(performance.timeOrigin + ended),
      durationMs: roundMs(durationMs),
      outcome: failed ? 'error' : 'ok'
    };
    if (scope.samples.length === maxSamples && compareSamples(sample, scope.samples.at(-1)) >= 0)
      return;
    if (kind === 'query') Object.assign(sample, queryIdentity(query));
    scope.samples.push(sample);
    scope.samples.sort(compareSamples);
    if (scope.samples.length > maxSamples) scope.samples.pop();
  }

  db.on('query', query => {
    let state = context.getStore();
    if (state && !state.closed && query.__knexQueryUid)
      state.pending.set(query.__knexQueryUid, performance.now());
  });

  function queryFinished(query, failed) {
    let state = context.getStore();
    let started = state?.pending.get(query.__knexQueryUid);
    if (started === undefined) return;
    state.pending.delete(query.__knexQueryUid);
    let ended = performance.now();
    let elapsed = ended - started;
    state.queryCount++;
    if (failed) state.failedQueryCount++;
    state.queryMs += elapsed;
    state.maxQueryMs = Math.max(state.maxQueryMs, elapsed);
    retain(state, 'query', ended, elapsed, failed, query);
  }
  db.on('query-response', (_result, query) => queryFinished(query, false));
  db.on('query-error', (_error, query) => queryFinished(query, true));

  pool?.on('acquireRequest', id => {
    let state = context.getStore();
    if (state && !state.closed) acquisitions.set(id, { state, started: performance.now() });
  });
  function acquisitionFinished(id, failed) {
    let acquisition = acquisitions.get(id);
    if (!acquisition) return;
    acquisitions.delete(id);
    let { state, started } = acquisition;
    if (state.closed) return;
    let ended = performance.now();
    let elapsed = ended - started;
    state.poolAcquireCount++;
    if (failed) state.failedPoolAcquireCount++;
    state.poolWaitMs += elapsed;
    state.maxPoolWaitMs = Math.max(state.maxPoolWaitMs, elapsed);
    retain(state, 'pool', ended, elapsed, failed);
  }
  pool?.on('acquireSuccess', id => acquisitionFinished(id, false));
  pool?.on('acquireFail', id => acquisitionFinished(id, true));

  function finish(state) {
    if (state.closed) return undefined;
    state.closed = true;
    state.pending.clear();
    if (!state.queryCount && !state.poolAcquireCount) return undefined;
    return {
      queryCount: state.queryCount,
      failedQueryCount: state.failedQueryCount,
      queryMs: roundMs(state.queryMs),
      maxQueryMs: roundMs(state.maxQueryMs),
      poolAcquireCount: state.poolAcquireCount,
      failedPoolAcquireCount: state.failedPoolAcquireCount,
      poolWaitMs: roundMs(state.poolWaitMs),
      maxPoolWaitMs: roundMs(state.maxPoolWaitMs),
      samples: state.samples
    };
  }

  return { scope, run: (state, work) => context.run(state, work), finish };
}
