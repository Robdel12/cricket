import { randomUUID } from 'node:crypto';

import { createCricketRuntime } from '../http/runtime.js';
import { frozenPlain } from '../immutable.js';
import { createTrace } from '../trace.js';
import { parseZod } from '../schema.js';
import { normalizeJobClock } from './clock.js';
import { createLocalQueueDriver } from './drivers/local.js';
import { createRedisQueueDriver } from './drivers/redis.js';
import { jobRequestId, planJobEnvelope } from './envelope.js';
import { jobResultFailed } from './errors.js';
import { createJobLedger } from './ledger.js';
import {
  createRecoverySnapshot,
  errorFromRecoveryDecision,
  normalizeRecoveryDecision
} from './recovery.js';
import {
  planCronSchedule,
  previousCronRun
} from './schedule.js';
import { retryAvailability } from './retry.js';
import { createTestQueueDriver } from './test-driver.js';

let heartbeatIntervalMs = 15_000;
let maxWorkerRunConcurrency = 100;

function toArray(value) {
  if (!value)
    return [];

  return Array.isArray(value) ? value : [value];
}

function normalizeFinishedJobIds(ids) {
  if (!Array.isArray(ids))
    throw new Error('jobs.removeFinished needs an array of job IDs');

  let uniqueIds = [];
  let seen = new Set();

  for (let id of ids) {
    if (typeof id !== 'string' || !id)
      throw new Error('jobs.removeFinished job IDs must be non-empty strings');

    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  return uniqueIds;
}

function finishedJobRemovalResult(result = {}) {
  return frozenPlain({
    removed: result.removed ?? [],
    missing: result.missing ?? [],
    skipped: result.skipped ?? []
  });
}

function jobsByName(jobs) {
  let byName = new Map();

  for (let job of jobs) {
    if (byName.has(job.name))
      throw new Error(`Cricket worker has duplicate job name ${job.name}.`);

    byName.set(job.name, job);
  }

  return byName;
}

function safeError(error) {
  return {
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.name ? { name: error.name } : {}),
    ...(error?.message ? { message: error.message } : {})
  };
}

function createLedgerRecorder({
  ledger,
  logger
}) {
  return async function recordLedger(action, envelope, write) {
    try {
      await write(ledger);
    } catch (error) {
      logger?.warn?.('job.ledger_failed', {
        action,
        envelopeId: envelope.id,
        jobName: envelope.name,
        queueName: envelope.queueName,
        error: safeError(error)
      });
    }
  };
}

function createProgressCapability(driver, recordLedger, envelope, attempt, emitJobEvent) {
  return {
    async update(progress) {
      let result = await driver.progress?.(envelope, progress, { attempt });

      if (result?.recorded === false)
        return false;

      await recordLedger('progressed', envelope, ledger => ledger.progressed(envelope, {
        progress
      }));
      await emitJobEvent('job.progressed', envelope, {
        progress
      });
      return true;
    }
  };
}

function shouldRetry(job, error, envelope, attempt) {
  if (!job.retry)
    return false;

  if (attempt >= job.retry.attempts)
    return false;

  if (job.retry.when)
    return job.retry.when({
      error,
      envelope,
      attempt
    }) !== false;

  return true;
}

function parseJobResult(job, result) {
  if (!job.result)
    return result;

  return parseZod(job.result, result, jobResultFailed);
}

function jobParent(envelope) {
  let { parentJobRunId } = envelope;
  return parentJobRunId ? { parentJobRunId } : {};
}

function jobRunContext(envelope, jobRunId) {
  return {
    jobRunId,
    requestId: jobRequestId(envelope),
    ...jobParent(envelope)
  };
}

function failureContext({
  envelope,
  error,
  attempt,
  jobRun,
  runtime,
  logger,
  trace,
  jobsCapability,
  progress
}) {
  return {
    input: envelope.input,
    context: envelope.context,
    error,
    failure: safeError(error),
    envelope,
    attempt,
    ...jobRun,
    services: runtime.services,
    logger,
    trace,
    lifecycle: runtime.lifecycle,
    jobs: jobsCapability,
    progress
  };
}

function createFailureHandler({
  envelope,
  attempt,
  job,
  jobRun,
  runtime,
  logger,
  trace,
  jobsCapability,
  progress,
  emitJobEvent
}) {
  return async function runFailureHandler(phase, error) {
    let handler = job.failure?.[phase];

    if (!handler)
      return;

    let originalError = safeError(error);

    try {
      await trace.span(`job.failure.${phase} ${job.name}`, failureTrace => handler(failureContext({
        envelope,
        error,
        attempt,
        jobRun,
        runtime,
        logger,
        trace: failureTrace,
        jobsCapability,
        progress
      })));
    } catch (handlerError) {
      let failure = safeError(handlerError);

      await emitJobEvent('job.failure_handler_failed', envelope, {
        jobRunId: jobRun.jobRunId,
        attempt,
        phase,
        error: failure,
        originalError
      });
      logger.error('job.failure_handler_failed', {
        phase,
        error: handlerError,
        originalError
      });
    }
  };
}

function createRecordingLogger(logger, driver, envelope, attempt) {
  function recordJobLog(level, event, metadata) {
    driver.recordLog?.(envelope, {
      level,
      event,
      metadata
    }, { attempt })?.catch?.(() => {});
  }

  function recordJobSpan(event, metadata) {
    if (event !== 'trace.span.finished' || !metadata?.span || !driver.recordSpan)
      return false;

    driver.recordSpan(envelope, {
      ...metadata.span,
      requestId: metadata.requestId,
      route: metadata.route
    }, { attempt })?.catch?.(() => {});
    return true;
  }

  function record(level, event, metadata = {}) {
    if (!recordJobSpan(event, metadata))
      recordJobLog(level, event, metadata);

    logger[level]?.(event, metadata);
  }

  return {
    debug(event, metadata) {
      record('debug', event, metadata);
    },

    info(event, metadata) {
      record('info', event, metadata);
    },

    warn(event, metadata) {
      record('warn', event, metadata);
    },

    error(event, metadata) {
      record('error', event, metadata);
    },

    child(metadata = {}) {
      return createRecordingLogger(logger.child(metadata), driver, envelope, attempt);
    }
  };
}

function timestamp(value) {
  let date = value instanceof Date ? value : new Date(value);
  return date.toISOString();
}

function combinedSignal(...signals) {
  let active = signals.filter(Boolean);

  if (!active.length)
    return undefined;

  return active.length === 1 ? active[0] : AbortSignal.any(active);
}

async function maintainHeartbeat({
  clock,
  driver,
  envelope,
  attempt,
  logger,
  signal
}) {
  while (!signal.aborted) {
    let until = new Date(new Date(clock.now()).getTime() + heartbeatIntervalMs);

    try {
      await clock.waitUntil(until, {
        signal
      });
    } catch (error) {
      if (error?.name === 'AbortError' || signal.aborted)
        return;

      logger.warn('job.heartbeat_wait_failed', {
        error
      });
      return;
    }

    if (signal.aborted)
      return;

    try {
      await driver.heartbeat?.(envelope, {
        attempt,
        now: clock.now()
      });
    } catch (error) {
      logger.warn('job.heartbeat_failed', {
        error
      });
    }
  }
}

function earliestTimestamp(values) {
  let timestamps = values
    .filter(Boolean)
    .map(value => new Date(value).getTime())
    .filter(value => !Number.isNaN(value));

  if (!timestamps.length)
    return undefined;

  return new Date(Math.min(...timestamps)).toISOString();
}

function scheduleContext(runtime, {
  now,
  scheduledFor
} = {}) {
  return {
    now,
    scheduledFor,
    env: process.env,
    services: runtime.services,
    lifecycle: runtime.lifecycle
  };
}

async function createDriver(queues, jobList, clock) {
  if (queues.local === true && (queues.driver || queues.redis || queues.test === true))
    throw new Error('queues.local cannot be combined with queues.driver, queues.redis, or queues.test');

  if (queues.driver)
    return queues.driver;

  if (queues.local === true)
    return createLocalQueueDriver({ now: clock.now });

  if (queues.test === true)
    return createTestQueueDriver();

  if (queues.redis)
    return await createRedisQueueDriver({
      ...queues.redis,
      queueNames: jobList
        .map(job => job.queue?.name)
        .filter(Boolean)
    });

  throw new Error('Cricket jobs need queues.driver, queues.redis, queues.local, or explicit queues.test');
}

async function recordEnqueue(result, envelope, recordLedger) {
  if (result.replaced)
    await recordLedger('superseded', result.replaced, ledger => ledger.cancelled(result.replaced, 'superseded'));

  if (result.enqueued) {
    let queued = result.envelope ?? envelope;
    await recordLedger('queued', queued, ledger => ledger.queued(queued));
  }
}

function createJobsCapability({
  driver,
  recordLedger,
  clock,
  logger
}) {
  let jobsCapability = {
    plan: planJobEnvelope,

    async enqueue(job, input, options = {}) {
      let envelope = planJobEnvelope(job, input, {
        ...options,
        now: options.now ?? clock.now
      });
      let result = await driver.enqueue(envelope);

      await recordEnqueue(result, envelope, recordLedger);

      let requestId = jobRequestId(envelope);
      if ((requestId || envelope.parentJobRunId) && result?.enqueued) {
        try {
          logger?.info?.('job.enqueued', {
            requestId,
            ...jobParent(envelope),
            jobName: envelope.name,
            queueName: envelope.queueName,
            envelopeId: envelope.id,
            availableAt: envelope.availableAt
          });
        } catch {
          // A trace log must not turn an accepted job into a failed enqueue.
        }
      }

      return result;
    },

    async enqueueMany(job, inputs, options = {}) {
      let results = [];

      for (let input of inputs)
        results.push(await jobsCapability.enqueue(job, input, options));

      return results;
    },

    async cancelPending(job, key) {
      if (typeof driver.cancelPending !== 'function')
        throw new Error('The configured Cricket jobs driver does not support cancelling pending work');

      if (!job.queue?.coalesceKey || typeof key !== 'string' || !key)
        throw new Error('jobs.cancelPending needs a coalescing job and its resolved key');

      let envelope = await driver.cancelPending({
        name: job.name,
        queueName: job.queue.name,
        coalesceKey: key
      });

      if (envelope)
        await recordLedger('cancelled', envelope, ledger => ledger.cancelled(envelope, 'cancelled'));

      return frozenPlain({ cancelled: Boolean(envelope) });
    },

    async removeFinished(ids) {
      let uniqueIds = normalizeFinishedJobIds(ids);

      if (!uniqueIds.length)
        return finishedJobRemovalResult();

      if (typeof driver.removeFinished !== 'function')
        throw new Error('The configured Cricket jobs driver does not support removing finished jobs');

      return finishedJobRemovalResult(await driver.removeFinished(uniqueIds));
    }
  };

  return jobsCapability;
}

/**
 * Create a producer-side Cricket jobs capability.
 *
 * Use this in app runtimes that need to enqueue job envelopes without starting
 * a worker loop. It shares the same queue driver and optional ledger behavior
 * as `startCricketWorker`.
 *
 * @param {object} [options]
 * @param {object} [options.clock] - Clock with `now` and optional `waitUntil` functions.
 * @param {object[]} [options.jobs] - Job contracts used to initialize queue names.
 * @param {object} [options.ledger] - Job ledger options.
 * @param {object} [options.ledger.db] - Knex database handle for ledger writes.
 * @param {string} [options.ledger.tableName='cricket_jobs'] - Ledger table name.
 * @param {object} [options.logger] - Logger used for best-effort ledger warnings.
 * @param {object} [options.queues] - Queue driver configuration, including `{ local: true }` for an in-process driver. Choose local mode by itself.
 * @returns {Promise<object>} Producer controls, driver, ledger, and jobs capability.
 */
export async function createCricketJobs({
  clock: clockOptions,
  jobs = [],
  ledger: ledgerOptions = {},
  logger,
  queues = {}
} = {}) {
  let clock = normalizeJobClock(clockOptions);
  let jobList = toArray(jobs);
  let driver = await createDriver(queues, jobList, clock);
  let ledger = createJobLedger(ledgerOptions);
  let recordLedger = createLedgerRecorder({
    ledger,
    logger
  });
  let jobsCapability = createJobsCapability({
    driver,
    recordLedger,
    clock,
    logger
  });

  return {
    driver,
    ledger,
    jobs: jobsCapability,
    cleanup: async () => {
      await driver.cleanup?.();
    }
  };
}

/**
 * Start a Cricket worker runtime for registered jobs.
 *
 * The worker reuses Cricket app assembly, so job `run` functions receive the
 * same services, logger, trace, lifecycle, and cleanup behavior as HTTP
 * handlers. Queue drivers remain at the runtime boundary.
 *
 * @param {object} cricketApp - App returned by `defineCricketApp`.
 * @param {object} [options]
 * @param {string|URL} [options.baseUrl] - Module URL used to resolve domain paths.
 * @param {object} [options.clock] - Clock with `now` and optional `waitUntil` functions.
 * @param {object[]} [options.jobs] - Domain-owned jobs this worker should execute. Manual apps may register jobs directly.
 * @param {object} [options.ledger] - Job ledger options.
 * @param {string} [options.ledger.tableName='cricket_jobs'] - Ledger table name.
 * @param {object} [options.queues] - Queue driver configuration, including `{ local: true }` for an in-process driver. Choose local mode by itself.
 * @returns {Promise<object>} Worker controls, runtime, driver, and jobs capability.
 */
export async function startCricketWorker(cricketApp, {
  baseUrl,
  clock: clockOptions,
  jobs = [],
  ledger: ledgerOptions = {},
  queues = {}
} = {}) {
  let clock = normalizeJobClock(clockOptions);
  let runtime = await createCricketRuntime(cricketApp, {
    baseUrl
  });
  let appJobs = toArray(runtime.contract.jobs);
  let selectedJobs = toArray(jobs);
  let driver;
  let jobList;
  let byName;

  try {
    if (runtime.contract.architecture === 'domains') {
      let outsideDomains = selectedJobs.filter(job => !appJobs.includes(job));

      if (outsideDomains.length > 0)
        throw new Error(`Cricket domain architecture cannot run unregistered jobs: ${outsideDomains.map(job => job.name ?? 'unnamed').join(', ')}`);
    }

    jobList = runtime.contract.architecture === 'domains'
      ? (selectedJobs.length > 0 ? selectedJobs : appJobs)
      : [...appJobs, ...selectedJobs];

    byName = jobsByName(jobList);
    driver = await createDriver(queues, jobList, clock);
  } catch (error) {
    await runtime.cleanup();
    throw error;
  }

  if (typeof driver.waitForWork !== 'function') {
    await driver.cleanup?.();
    await runtime.cleanup();
    throw new Error('Cricket worker queue drivers need waitForWork');
  }
  let ledger = createJobLedger({
    db: runtime.dependencies.db,
    ...ledgerOptions
  });
  let recordLedger = createLedgerRecorder({
    ledger,
    logger: runtime.logger
  });
  let activeClaims = new Set();
  let locallyExecutingEnvelopeIds = new Set();
  let activeRuns = new Set();
  let activeRunClaims = new Set();
  let runTaskWaiters = new Set();
  let currentRun;
  let clockCanDriveWorker = !clockOptions?.now || Boolean(clockOptions.waitUntil);
  let shuttingDown = false;
  let workerLifecycle = new AbortController();

  async function emitJobEvent(type, envelope, metadata = {}) {
    await runtime.observability.emit({
      type,
      jobName: envelope.name,
      ...(metadata.jobRunId ? { jobRunId: metadata.jobRunId } : {}),
      envelopeId: envelope.id,
      queueName: envelope.queueName,
      scheduleKey: envelope.scheduleKey,
      scheduledFor: envelope.scheduledFor,
      availableAt: envelope.availableAt,
      trigger: envelope.trigger,
      requestId: jobRequestId(envelope),
      ...jobParent(envelope),
      ...metadata
    });
  }

  let jobsCapability = createJobsCapability({
    driver,
    recordLedger,
    clock,
    logger: runtime.logger
  });

  async function retryJob({
    envelope,
    attempt,
    error,
    job,
    logger,
    jobRunId,
    runFailureHandler,
    recovering = false
  }) {
    let failure = safeError(error);
    let now = clock.now();
    let retry = retryAvailability(job.retry, attempt, now);

    let result = await driver.retry(envelope, {
      attempt,
      error,
      now,
      availableAt: retry.availableAt,
      recovering
    });

    if (result?.settled === false)
      return false;

    await recordLedger('retrying', envelope, ledger => ledger.retrying(envelope, {
      attempt,
      availableAt: retry.availableAt,
      error: failure,
      status: retry.delayMs ? 'delayed' : 'queued'
    }));
    await emitJobEvent('job.retry_scheduled', envelope, {
      ...(jobRunId ? { jobRunId } : {}),
      attempt,
      availableAt: retry.availableAt,
      delayMs: retry.delayMs,
      error: failure
    });
    logger.warn('job.retry_scheduled', {
      availableAt: retry.availableAt,
      delayMs: retry.delayMs,
      error
    });
    await runFailureHandler?.('retrying', error);
    return true;
  }

  async function failJob({
    envelope,
    attempt,
    error,
    logger,
    jobRunId,
    runFailureHandler,
    recovering = false
  }) {
    let failure = safeError(error);

    let result = await driver.fail(envelope, error, {
      attempt,
      recovering
    });

    if (result?.settled === false)
      return false;

    await recordLedger('failed', envelope, ledger => ledger.failed(envelope, {
      attempt,
      error: failure
    }));
    await emitJobEvent('job.failed', envelope, {
      ...(jobRunId ? { jobRunId } : {}),
      attempt,
      error: failure
    });
    logger.error('job.failed', {
      error
    });
    await runFailureHandler?.('exhausted', error);
    return true;
  }

  async function runClaim(claim) {
    let envelope = claim.envelope;
    let job = byName.get(envelope.name);

    if (!job)
      throw new Error(`No job registered for ${envelope.name}`);

    let jobRun = jobRunContext(envelope, `jobrun_${randomUUID()}`);
    let logger = createRecordingLogger(runtime.logger.child({
      jobName: job.name,
      jobRunId: jobRun.jobRunId,
      envelopeId: envelope.id,
      queueName: envelope.queueName,
      attempt: claim.attempt,
      ...jobParent(envelope),
      ...(envelope.scheduleKey ? { scheduleKey: envelope.scheduleKey } : {}),
      ...(envelope.scheduledFor ? { scheduledFor: envelope.scheduledFor } : {}),
      ...(jobRun.requestId ? { requestId: jobRun.requestId } : {})
    }), driver, envelope, claim.attempt);
    let replay = runtime.observability.createReplay();
    let trace = createTrace({
      logger,
      replay,
      requestId: jobRun.requestId ?? jobRun.jobRunId,
      context: {
        jobName: job.name,
        jobRunId: jobRun.jobRunId,
        envelopeId: envelope.id,
        queueName: envelope.queueName,
        ...jobParent(envelope),
        ...(envelope.scheduleKey ? { scheduleKey: envelope.scheduleKey } : {}),
        ...(envelope.scheduledFor ? { scheduledFor: envelope.scheduledFor } : {})
      }
    });
    let progress = createProgressCapability(driver, recordLedger, envelope, claim.attempt, emitJobEvent);
    let runFailureHandler = createFailureHandler({
      envelope,
      attempt: claim.attempt,
      job,
      jobRun,
      runtime,
      logger,
      trace,
      jobsCapability,
      progress,
      emitJobEvent
    });

    await recordLedger('started', envelope, ledger => ledger.started(envelope, {
      attempt: claim.attempt,
      jobRunId: jobRun.jobRunId
    }));
    await driver.heartbeat?.(envelope, {
      attempt: claim.attempt,
      now: clock.now()
    });
    await emitJobEvent('job.started', envelope, {
      jobRunId: jobRun.jobRunId,
      attempt: claim.attempt
    });
    logger.info('job.started');
    let claimLifecycle = new AbortController();
    let heartbeat = maintainHeartbeat({
      clock,
      driver,
      envelope,
      attempt: claim.attempt,
      logger,
      signal: claimLifecycle.signal
    });

    let observation = runtime.databaseObservation;
    let databaseScope = observation?.scope();
    try {
      let run = () => trace.span(`job.run ${job.name}`, runTrace => job.run({
        input: envelope.input,
        context: envelope.context,
        envelope,
        attempt: claim.attempt,
        ...jobRun,
        services: runtime.services,
        logger,
        trace: runTrace,
        lifecycle: runtime.lifecycle,
        jobs: jobsCapability,
        progress
      }));
      let result = await (databaseScope ? observation.run(databaseScope, run) : run());
      let parsedResult = parseJobResult(job, result);

      let settlement = await driver.complete(envelope, parsedResult, {
        attempt: claim.attempt
      });

      if (settlement?.settled === false)
        return undefined;

      await recordLedger('completed', envelope, ledger => ledger.completed(envelope, {
        result: parsedResult
      }));
      await emitJobEvent('job.completed', envelope, {
        jobRunId: jobRun.jobRunId,
        attempt: claim.attempt
      });
      logger.info('job.completed');

      return parsedResult;
    } catch (error) {
      if (shouldRetry(job, error, envelope, claim.attempt)) {
        await retryJob({
          envelope,
          attempt: claim.attempt,
          jobRunId: jobRun.jobRunId,
          error,
          job,
          logger,
          runFailureHandler
        });
        return undefined;
      }

      await failJob({
        envelope,
        attempt: claim.attempt,
        jobRunId: jobRun.jobRunId,
        error,
        logger,
        runFailureHandler
      });
      throw error;
    } finally {
      claimLifecycle.abort();
      await heartbeat;
      let database = databaseScope && observation.finish(databaseScope);
      if (database) {
        let activity = {
          type: 'database.activity',
          jobName: job.name,
          jobRunId: jobRun.jobRunId,
          requestId: jobRun.requestId,
          database
        };
        try {
          logger.info(activity.type, { database });
        } catch {
          // A diagnostics sink cannot change job settlement.
        }
        await replay.emit(activity);
      }
    }
  }

  async function executeClaim(claim) {
    locallyExecutingEnvelopeIds.add(claim.envelope.id);
    let execution = runClaim(claim);
    activeClaims.add(execution);

    try {
      return await execution;
    } finally {
      activeClaims.delete(execution);
      locallyExecutingEnvelopeIds.delete(claim.envelope.id);
    }
  }

  function notifyRunTaskChange() {
    for (let waiter of [...runTaskWaiters])
      waiter.notify();
  }

  function waitForRunTaskChange(signal) {
    let resolve;
    let settled = false;
    let onAbort;
    let promise = new Promise(resolvePromise => {
      resolve = resolvePromise;
    });

    function remove() {
      runTaskWaiters.delete(waiter);
      signal?.removeEventListener('abort', onAbort);
    }

    function finish() {
      if (settled)
        return;

      settled = true;
      remove();
      resolve('changed');
    }

    let waiter = { notify: finish };
    let cancel = () => {
      if (settled)
        return;

      settled = true;
      remove();
      resolve('cancelled');
    };

    if (signal?.aborted)
      finish();
    else {
      runTaskWaiters.add(waiter);
      onAbort = finish;
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    return {
      promise,
      cancel
    };
  }

  async function recover({
    throwOnError = false,
    excludeLocal = false
  } = {}) {
    let results = [];
    let candidates = await driver.recoveryCandidates?.({
      now: clock.now()
    }) ?? [];
    let localEnvelopeIds = excludeLocal
      ? new Set(locallyExecutingEnvelopeIds)
      : new Set();

    for (let candidate of candidates) {
      let envelope = candidate.envelope;
      if (localEnvelopeIds.has(envelope.id))
        continue;
      let job = byName.get(envelope.name);

      if (!job?.recover)
        continue;

      let now = clock.now();
      let snapshot = createRecoverySnapshot({
        candidate,
        now: now instanceof Date ? now.toISOString() : String(now)
      });
      let jobRun = jobRunContext(envelope, candidate.jobRunId ?? `jobrun_${randomUUID()}`);
      let logger = createRecordingLogger(runtime.logger.child({
        jobName: job.name,
        envelopeId: envelope.id,
        queueName: envelope.queueName,
        attempt: candidate.attempt,
        ...jobRun
      }), driver, envelope, candidate.attempt);
      let trace = createTrace({
        logger,
        replay: runtime.observability.createReplay(),
        requestId: jobRun.requestId ?? jobRun.jobRunId,
        context: {
          jobName: job.name,
          envelopeId: envelope.id,
          queueName: envelope.queueName,
          ...jobParent(envelope),
          jobRunId: jobRun.jobRunId
        }
      });
      let progress = createProgressCapability(
        driver,
        recordLedger,
        envelope,
        candidate.attempt,
        emitJobEvent
      );
      let runFailureHandler = createFailureHandler({
        envelope,
        attempt: candidate.attempt,
        job,
        jobRun,
        runtime,
        logger,
        trace,
        jobsCapability,
        progress,
        emitJobEvent
      });

      try {
        let decision = normalizeRecoveryDecision(await job.recover({
          run: snapshot.run,
          ledger: snapshot.ledger,
          logs: snapshot.logs,
          spans: snapshot.spans,
          progress: snapshot.progress,
          now,
          logger,
          trace
        }));
        let applied = true;

        if (decision.action === 'retry') {
          let error = errorFromRecoveryDecision(decision);

          applied = await retryJob({
            envelope,
            attempt: candidate.attempt,
            jobRunId: jobRun.jobRunId,
            error,
            job,
            logger,
            runFailureHandler,
            recovering: true
          });
        }

        if (decision.action === 'fail') {
          let error = errorFromRecoveryDecision(decision);

          applied = await failJob({
            envelope,
            attempt: candidate.attempt,
            jobRunId: jobRun.jobRunId,
            error,
            logger,
            runFailureHandler,
            recovering: true
          });
        }

        if (decision.action !== 'continue') {
          await emitJobEvent('job.recovery.decided', envelope, {
            attempt: candidate.attempt,
            decision,
            applied
          });
          logger.info('job.recovery.decided', {
            decision,
            applied
          });
        }

        results.push({
          envelope,
          decision,
          ...(decision.action === 'continue' ? {} : { applied })
        });
      } catch (error) {
        if (throwOnError)
          throw error;

        results.push({
          envelope,
          error: safeError(error)
        });
      }
    }

    return results;
  }

  async function drainReady({ signal, throwOnError = true }, maxJobs) {
    let results = [];

    await driver.promoteDelayed?.({
      now: clock.now()
    });

    while (!shuttingDown && !signal?.aborted && results.length < maxJobs) {
      let claim = await driver.claim();

      if (!claim)
        return results;

      try {
        results.push(await executeClaim(claim));
      } catch (error) {
        if (throwOnError)
          throw error;

        results.push({
          error: safeError(error)
        });
      }
    }

    return results;
  }

  async function drain(options = {}) {
    return drainReady(options, Infinity);
  }

  async function startSchedule(job) {
    let now = clock.now();
    let enabled = job.schedule.enabled
      ? job.schedule.enabled(scheduleContext(runtime, {
        now
      }))
      : true;
    let state = await driver.scheduleState?.(job);
    let lastRunAt = state?.lastRunAt ?? previousCronRun(job.schedule, now);
    let plan = planCronSchedule(job.schedule, {
      lastRunAt,
      now,
      limit: 1
    });

    await driver.registerSchedule?.(job, {
      enabled,
      lastRunAt,
      nextRunAt: plan.nextRunAt
    });

    if (!enabled || !job.schedule.runOnStartup)
      return;

    let scheduledFor = timestamp(now);

    await jobsCapability.enqueue(job, job.schedule.input(scheduleContext(runtime, {
      now,
      scheduledFor
    })), {
      context: {
        source: `schedule:${job.schedule.key}`
      },
      scheduleKey: job.schedule.key,
      scheduledFor,
      trigger: 'startup'
    });
  }

  async function tickSchedules({
    now = clock.now(),
    limit = 10
  } = {}) {
    let materialized = [];

    for (let job of jobList) {
      if (!job.schedule)
        continue;

      let enabled = job.schedule.enabled
        ? job.schedule.enabled(scheduleContext(runtime, {
          now
        }))
        : true;
      let state = await driver.scheduleState?.(job);
      let lastRunAt = state?.lastRunAt ?? previousCronRun(job.schedule, now);
      let plan = planCronSchedule(job.schedule, {
        lastRunAt,
        now,
        limit
      });

      if (!enabled) {
        await driver.updateSchedule?.(job, {
          enabled: false,
          lastRunAt: plan.due.at(-1)?.scheduledFor ?? lastRunAt,
          nextRunAt: plan.nextRunAt,
          missed: plan.missed
        });
        continue;
      }

      for (let slot of plan.due) {
        let envelope = jobsCapability.plan(job, job.schedule.input(scheduleContext(runtime, {
          now,
          scheduledFor: slot.scheduledFor
        })), {
          context: {
            source: `schedule:${job.schedule.key}`
          },
          now: () => now,
          scheduleKey: job.schedule.key,
          scheduledFor: slot.scheduledFor,
          trigger: 'cron',
          createId: () => `jobenv_${slot.slotId.replace(/[^a-zA-Z0-9_:-]/g, '_')}`
        });
        let result = driver.materializeSchedule
          ? await driver.materializeSchedule(envelope, {
            slotId: slot.slotId
          })
          : await driver.enqueue(envelope);

        await recordEnqueue(result, envelope, recordLedger);

        materialized.push(result);
      }

      await driver.updateSchedule?.(job, {
        enabled: true,
        lastRunAt: plan.due.at(-1)?.scheduledFor ?? lastRunAt,
        nextRunAt: plan.nextRunAt,
        missed: plan.missed
      });
    }

    await driver.promoteDelayed?.({
      now
    });

    return materialized;
  }

  async function nextScheduleBoundary() {
    let boundaries = [];

    for (let job of jobList) {
      if (!job.schedule)
        continue;

      let state = await driver.scheduleState?.(job);

      boundaries.push(state?.nextRunAt);
    }

    return earliestTimestamp(boundaries);
  }

  async function nextWorkerBoundary() {
    return earliestTimestamp([
      await driver.nextAvailableAt?.(),
      await nextScheduleBoundary()
    ]);
  }

  async function runLoop({
    signal,
    throwOnError = false,
    concurrency: concurrencyLimit = 1
  } = {}) {
    if (!clockCanDriveWorker)
      throw new Error('worker.run with a custom clock.now needs clock.waitUntil');
    if (!Number.isSafeInteger(concurrencyLimit) ||
        concurrencyLimit < 1 || concurrencyLimit > maxWorkerRunConcurrency)
      throw new Error(`worker.run concurrency must be an integer from 1 to ${maxWorkerRunConcurrency}`);

    let runSignal = combinedSignal(signal, workerLifecycle.signal);
    let failedRunController = new AbortController();
    let stopRunController = new AbortController();
    let waitSignal = combinedSignal(runSignal, failedRunController.signal, stopRunController.signal);
    let pendingWorkWait;
    let pendingWorkController;
    let runErrors = [];
    let loopError;

    function startClaim(claim) {
      let execution = executeClaim(claim);
      activeRunClaims.add(execution);
      execution.then(() => {
        activeRunClaims.delete(execution);
        notifyRunTaskChange();
      }, error => {
        activeRunClaims.delete(execution);
        if (throwOnError) {
          runErrors.push(error);
          failedRunController.abort();
        }
        notifyRunTaskChange();
      });
    }

    async function workWait() {
      if (!pendingWorkWait) {
        pendingWorkController = new AbortController();
        pendingWorkWait = (async () => {
          let until = await nextWorkerBoundary();
          return await driver.waitForWork({
            signal: combinedSignal(waitSignal, pendingWorkController.signal),
            until,
            now: clock.now(),
            waitUntil: clock.waitUntil
          });
        })().then(wait => ({ wait }), error => ({ error }));
      }
      return await pendingWorkWait;
    }

    async function cancelPendingWorkWait() {
      if (!pendingWorkWait)
        return;

      pendingWorkController.abort();
      let result = await pendingWorkWait;
      pendingWorkWait = undefined;
      pendingWorkController = undefined;
      return result;
    }

    try {
      while (!runSignal.aborted && !(throwOnError && runErrors.length)) {
        await recover({ throwOnError, excludeLocal: true });
        await tickSchedules();
        await driver.promoteDelayed?.({
          now: clock.now()
        });

        let claimed = false;
        while (!runSignal.aborted &&
            !(throwOnError && runErrors.length) &&
            activeRunClaims.size < concurrencyLimit) {
          let claim = await driver.claim();
          if (!claim)
            break;

          // A claim that resolves while abort is in flight is already accepted;
          // start and join it before the run loop exits.
          startClaim(claim);
          claimed = true;
        }

        if (runSignal.aborted || (throwOnError && runErrors.length))
          break;

        if (claimed)
          continue;

        if (activeRunClaims.size >= concurrencyLimit) {
          let taskWait = waitForRunTaskChange(runSignal);
          try {
            await taskWait.promise;
          } finally {
            taskWait.cancel();
          }
          continue;
        }

        let taskWait = waitForRunTaskChange();
        let activity = await Promise.race([
          taskWait.promise.then(() => ({ type: 'task' })),
          workWait().then(result => ({ type: 'work', result }))
        ]);

        if (activity.type === 'task') {
          taskWait.cancel();
          let result = await cancelPendingWorkWait();
          if (result?.error && result.error?.name !== 'AbortError') {
            loopError = result.error;
            break;
          }
          continue;
        }

        taskWait.cancel();
        pendingWorkWait = undefined;
        pendingWorkController = undefined;
        if (activity.result.error) {
          let error = activity.result.error;
          if (!runSignal.aborted && !failedRunController.signal.aborted && error?.name !== 'AbortError')
            loopError = error;
          break;
        }
        if (activity.result.wait?.reason === 'aborted')
          break;
      }
    } catch (error) {
      loopError = error;
    } finally {
      stopRunController.abort();
      if (pendingWorkWait) {
        let result = await pendingWorkWait;
        pendingWorkWait = undefined;
        pendingWorkController = undefined;
        if (result.error && !loopError && !runSignal.aborted &&
            !failedRunController.signal.aborted && result.error?.name !== 'AbortError')
          loopError = result.error;
      }
      await Promise.allSettled([...activeRunClaims]);
    }

    if (throwOnError && runErrors.length) {
      if (runErrors.length === 1)
        throw runErrors[0];
      throw new AggregateError(runErrors, 'Worker run failed');
    }
    if (loopError)
      throw loopError;
  }

  async function run(options = {}) {
    if (currentRun)
      throw new Error('worker.run is already active; configure concurrency on its active call');

    let execution = runLoop(options);
    currentRun = execution;
    activeRuns.add(execution);

    try {
      return await execution;
    } finally {
      activeRuns.delete(execution);
      if (currentRun === execution)
        currentRun = undefined;
    }
  }

  for (let job of jobList) {
    if (job.schedule)
      await startSchedule(job);
  }

  async function cleanup() {
    shuttingDown = true;
    workerLifecycle.abort();
    await Promise.allSettled([...activeRuns]);
    await Promise.allSettled([...activeClaims]);

    try {
      await driver.cleanup?.();
    } finally {
      await runtime.cleanup?.();
    }
  }

  return {
    runtime,
    driver,
    ledger,
    jobs: jobsCapability,
    schedules: {
      tick: tickSchedules
    },
    drain,
    recover,
    run,
    cleanup
  };
}
