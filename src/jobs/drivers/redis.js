import { frozenPlain } from '../../immutable.js';
import { compareClaimOrder } from '../policy.js';
import {
  claimScript,
  delayedPromotionBatchSize,
  enqueueScript,
  evidenceScript,
  heartbeatScript,
  progressScript,
  promoteDelayedScript,
  recoveryHeaderScript,
  registerScheduleScript,
  removeFinishedScript,
  retryScript,
  settleScript,
  updateScheduleScript
} from './redis-scripts.js';
import { createRedisSocketClient, redisCommand } from './redis-client.js';

function keyFor(prefix, ...parts) {
  return [prefix, ...parts].join(':');
}

function envelopeKey(prefix, id) {
  return keyFor(prefix, 'envelope', id);
}

function runKey(prefix, id) {
  return keyFor(prefix, 'run', id);
}

function leaseKey(prefix, id) {
  return keyFor(prefix, 'lease', id);
}

function readyKey(prefix, queueName) {
  return keyFor(prefix, 'ready', queueName);
}

function eventsKey(prefix, id) {
  return keyFor(prefix, 'events', id);
}

function progressKey(prefix, id) {
  return keyFor(prefix, 'progress', id);
}

function logsKey(prefix, id) {
  return keyFor(prefix, 'logs', id);
}

function spansKey(prefix, id) {
  return keyFor(prefix, 'spans', id);
}

function runningKey(prefix) {
  return keyFor(prefix, 'running');
}

function wakeupsKey(prefix) {
  return keyFor(prefix, 'wakeups');
}

function scheduleKey(prefix, key) {
  return keyFor(prefix, 'schedule', key);
}

function scheduleSlotKey(prefix, slotId) {
  return keyFor(prefix, 'schedule', 'slot', slotId);
}

function delayedKey(prefix) {
  return keyFor(prefix, 'delayed');
}

function duplicateKeyFor(prefix, envelope) {
  if (!envelope.idempotencyKey)
    return undefined;

  return keyFor(prefix, 'idempotency', envelope.name, envelope.idempotencyKey);
}

function addQueueName(queues, queueName) {
  if (!queues.includes(queueName))
    queues.push(queueName);
}

function readyMember(envelope) {
  return JSON.stringify([
    envelope.createdAt,
    envelope.id
  ]);
}

function priorityScore(envelope) {
  return -(envelope.priority ?? 0);
}

/**
 * Create a Redis-backed Cricket queue driver.
 *
 * Redis stores Cricket job coordination structures: immutable envelopes,
 * ordered ready sets, running membership, run hashes, leases, progress streams,
 * schedule metadata, and wakeup tokens. Product records stay outside the driver.
 *
 * @param {object} [options]
 * @param {object} [options.client] - Existing Redis client-like object.
 * @param {number} [options.completedEvidenceTtlSeconds=0] - Seconds to keep logs and spans after success. Zero keeps them until cleanup.
 * @param {number} [options.finishedScheduleSlotTtlSeconds=0] - Seconds to keep a cron slot marker after removing its finished job. Zero removes the marker with the job.
 * @param {string} [options.prefix='cricket:jobs'] - Redis key prefix.
 * @param {string[]} [options.queueNames] - Queue names to claim from.
 * @param {string} [options.url] - Redis URL used when no client is supplied.
 * @param {object} [options.tls] - Node TLS options for `rediss://` URLs.
 * @returns {Promise<object>} Redis queue driver.
 */
export async function createRedisQueueDriver({
  client,
  completedEvidenceTtlSeconds = 0,
  finishedScheduleSlotTtlSeconds = 0,
  prefix = 'cricket:jobs',
  queueNames = [],
  tls: tlsOptions,
  url
} = {}) {
  if (!Number.isSafeInteger(completedEvidenceTtlSeconds) || completedEvidenceTtlSeconds < 0)
    throw new Error('Redis completedEvidenceTtlSeconds must be a nonnegative integer');

  if (!Number.isSafeInteger(finishedScheduleSlotTtlSeconds) || finishedScheduleSlotTtlSeconds < 0)
    throw new Error('Redis finishedScheduleSlotTtlSeconds must be a nonnegative integer');

  let ownsClient = !client;
  let redis = client ?? await createRedisSocketClient(url, tlsOptions);
  let waitRedis;
  let closed = false;

  async function createWaitClient({ signal } = {}) {
    if (signal?.aborted) {
      let error = new Error('Redis wait client creation aborted');
      error.name = 'AbortError';
      throw error;
    }

    if (ownsClient)
      return await createRedisSocketClient(url, tlsOptions, { signal });

    if (typeof redis.duplicate !== 'function')
      throw new Error('App-provided Redis clients need duplicate() for blocking waits');

    let duplicate = await redis.duplicate();
    let duplicateClosed = false;
    async function closeDuplicate() {
      if (duplicateClosed)
        return;

      duplicateClosed = true;
      if (typeof duplicate.disconnect === 'function')
        await duplicate.disconnect();
      else
        await duplicate.quit?.();
    }

    if (signal?.aborted) {
      await closeDuplicate();
      throw Object.assign(new Error('Redis wait client creation aborted'), {
        name: 'AbortError'
      });
    }

    try {
      if (duplicate.isOpen === false && typeof duplicate.connect === 'function') {
        let connecting = duplicate.connect();

        if (signal) {
          let aborted = Promise.withResolvers();
          let onAbort = () => aborted.reject(Object.assign(
            new Error('Redis wait client creation aborted'), {
              name: 'AbortError'
            }
          ));
          signal.addEventListener('abort', onAbort, {
            once: true
          });

          if (signal.aborted)
            onAbort();

          try {
            await Promise.race([connecting, aborted.promise]);
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
        } else {
          await connecting;
        }
      }
    } catch (error) {
      await closeDuplicate();
      throw error;
    }

    return duplicate;
  }

  async function disconnectWaitClient() {
    let client = waitRedis;
    waitRedis = undefined;

    if (typeof client?.disconnect === 'function')
      await client.disconnect();
    else
      await client?.quit?.();
  }

  try {
    waitRedis = await createWaitClient();
  } catch (error) {
    if (ownsClient)
      await redis.quit?.();
    throw error;
  }

  let queues = [...new Set(queueNames)];

  async function callRedis(name, ...args) {
    return await redisCommand(redis, name, ...args);
  }

  async function callWaitRedis(name, ...args) {
    return await redisCommand(waitRedis, name, ...args);
  }

  async function readEnvelope(id) {
    let text = await callRedis('GET', envelopeKey(prefix, id));
    return text ? JSON.parse(text) : undefined;
  }

  async function readList(key) {
    let length = Number(await callRedis('LLEN', key));
    let values = [];

    for (let start = 0; start < length; start += 100) {
      let batch = await callRedis(
        'LRANGE',
        key,
        String(start),
        String(Math.min(start + 99, length - 1))
      );

      values.push(...(batch ?? []).map(value => JSON.parse(value)));
    }

    return values;
  }

  function eventFor(type, envelope, metadata = {}) {
    return {
      type,
      envelopeId: envelope.id,
      jobName: envelope.name,
      queueName: envelope.queueName,
      timestamp: new Date().toISOString(),
      ...metadata
    };
  }

  async function runScript(script, keys, args = []) {
    return await callRedis('EVAL', script, String(keys.length), ...keys, ...args.map(String));
  }

  async function runJsonScript(script, keys, args = []) {
    let value = await runScript(script, keys, args);
    return value ? JSON.parse(value) : undefined;
  }

  async function settleEnvelope(envelope, {
    attempt,
    event,
    recovering = false,
    status,
    value,
    valueField
  }) {
    let duplicateKey = duplicateKeyFor(prefix, envelope);
    let settled = await runScript(settleScript, [
      runningKey(prefix),
      runKey(prefix, envelope.id),
      leaseKey(prefix, envelope.id),
      eventsKey(prefix, envelope.id),
      duplicateKey ?? keyFor(prefix, 'unused', 'idempotency'),
      logsKey(prefix, envelope.id),
      spansKey(prefix, envelope.id)
    ], [
      envelope.id,
      attempt,
      status,
      valueField,
      JSON.stringify(value),
      JSON.stringify(event),
      duplicateKey ? 1 : 0,
      recovering ? 1 : 0,
      completedEvidenceTtlSeconds
    ]);

    return frozenPlain({
      settled: settled === 1
    });
  }

  async function recordEvidence(envelope, evidence, key, attempt) {
    let recorded = await runScript(evidenceScript, [
      runningKey(prefix),
      runKey(prefix, envelope.id),
      key,
      leaseKey(prefix, envelope.id)
    ], [
      envelope.id,
      attempt,
      JSON.stringify({
        ...evidence,
        timestamp: evidence.timestamp ?? new Date().toISOString()
      })
    ]);

    return frozenPlain({
      recorded: recorded === 1
    });
  }

  async function readyCandidates() {
    let candidates = new Map();

    for (let queueName of queues) {
      let key = readyKey(prefix, queueName);
      let cursor = '0';

      do {
        let result = await callRedis('ZSCAN', key, cursor, 'COUNT', '100');
        cursor = String(result?.[0] ?? '0');
        let entries = result?.[1] ?? [];
        let members = [];

        for (let index = 0; index < entries.length; index += 2)
          members.push(entries[index]);

        if (!members.length)
          continue;

        let identities = members.map(member => ({
          id: JSON.parse(member)[1],
          member
        }));
        let envelopes = await callRedis(
          'MGET',
          ...identities.map(({ id }) => envelopeKey(prefix, id))
        );

        for (let index = 0; index < identities.length; index += 1) {
          let identity = identities[index];
          let text = envelopes?.[index];

          if (!text) {
            await callRedis('ZREM', key, identity.member);
            continue;
          }

          candidates.set(identity.id, {
            envelope: JSON.parse(text),
            member: identity.member,
            readyKey: key
          });
        }
      } while (cursor !== '0');
    }

    return [...candidates.values()]
      .sort((left, right) => compareClaimOrder(left.envelope, right.envelope));
  }

  function isAvailable(envelope, now) {
    return new Date(envelope.availableAt ?? envelope.createdAt) <= new Date(now ?? envelope.createdAt);
  }

  async function enqueueEnvelope(envelope, {
    slotId
  } = {}) {
    if (envelope.coalesceKey)
      throw new Error('Coalescing jobs need the Cricket local queue driver');

    addQueueName(queues, envelope.queueName);

    let duplicateKey = duplicateKeyFor(prefix, envelope);
    let slotKey = slotId ? scheduleSlotKey(prefix, slotId) : undefined;
    let ready = isAvailable(envelope);
    let result = await runJsonScript(enqueueScript, [
      envelopeKey(prefix, envelope.id),
      runKey(prefix, envelope.id),
      readyKey(prefix, envelope.queueName),
      delayedKey(prefix),
      eventsKey(prefix, envelope.id),
      wakeupsKey(prefix),
      duplicateKey ?? keyFor(prefix, 'unused', 'idempotency'),
      slotKey ?? keyFor(prefix, 'unused', 'schedule-slot')
    ], [
      JSON.stringify(envelope),
      envelope.id,
      prefix,
      readyMember(envelope),
      priorityScore(envelope),
      new Date(envelope.availableAt).getTime(),
      ready ? 1 : 0,
      JSON.stringify(eventFor('queued', envelope)),
      envelope.queueName,
      duplicateKey ? 1 : 0,
      slotKey ? 1 : 0
    ]);

    if (result.status === 'duplicate')
      return frozenPlain({
        enqueued: false,
        duplicate: true,
        envelope: await readEnvelope(result.id) ?? envelope
      });

    return frozenPlain({
      enqueued: true,
      duplicate: false,
      envelope
    });
  }

  return {
    /**
     * PING the existing command connection without reconnecting or reading jobs.
     * This does not check the blocking-wait connection or worker progress.
     * @returns {Promise<{status: 'connected'|'disconnected'|'closed'}>} Frozen transport fact.
     */
    async checkConnection() {
      if (closed)
        return frozenPlain({ status: 'closed' });

      try {
        let reply = await callRedis('PING');
        let status = reply === 'PONG' ? 'connected' : 'disconnected';
        return frozenPlain({ status: closed ? 'closed' : status });
      } catch {
        return frozenPlain({ status: closed ? 'closed' : 'disconnected' });
      }
    },

    async enqueue(envelope) {
      return await enqueueEnvelope(envelope);
    },

    async claim() {
      let candidates = await readyCandidates();

      for (let candidate of candidates) {
        let envelope = candidate.envelope;
        let result = await runJsonScript(claimScript, [
          runningKey(prefix),
          candidate.readyKey,
          envelopeKey(prefix, envelope.id),
          runKey(prefix, envelope.id),
          leaseKey(prefix, envelope.id),
          eventsKey(prefix, envelope.id),
          logsKey(prefix, envelope.id),
          spansKey(prefix, envelope.id),
          progressKey(prefix, envelope.id)
        ], [
          prefix,
          new Date().toISOString(),
          60,
          envelope.id,
          candidate.member
        ]);

        if (result.status !== 'claimed')
          continue;

        return frozenPlain({
          envelope: result.envelope,
          attempt: Number(result.attempt)
        });
      }

      return undefined;
    },

    async progress(envelope, progress, {
      attempt
    } = {}) {
      let progressEntry = JSON.stringify({
        progress,
        timestamp: new Date().toISOString()
      });
      let result = await runScript(progressScript, [
        runningKey(prefix),
        runKey(prefix, envelope.id),
        progressKey(prefix, envelope.id),
        eventsKey(prefix, envelope.id),
        leaseKey(prefix, envelope.id)
      ], [
        envelope.id,
        attempt,
        progressEntry,
        JSON.stringify(eventFor('progressed', envelope, { progress }))
      ]);

      return frozenPlain({
        recorded: result === 1
      });
    },

    async complete(envelope, result, {
      attempt
    } = {}) {
      return await settleEnvelope(envelope, {
        attempt,
        event: eventFor('completed', envelope, { attempt }),
        status: 'completed',
        value: result,
        valueField: 'result'
      });
    },

    async fail(envelope, error, {
      attempt,
      recovering = false
    } = {}) {
      let failure = {
        code: error?.code,
        name: error?.name,
        message: error?.message
      };

      return await settleEnvelope(envelope, {
        attempt,
        event: eventFor('failed', envelope, {
          attempt,
          error: failure
        }),
        recovering,
        status: 'failed',
        value: failure,
        valueField: 'error'
      });
    },

    async retry(envelope, {
      attempt,
      availableAt,
      now = new Date(),
      recovering = false
    } = {}) {
      let retryEnvelope = {
        ...envelope,
        availableAt: availableAt ?? new Date(now).toISOString()
      };
      let ready = isAvailable(retryEnvelope, now);
      let settled = await runScript(retryScript, [
        runningKey(prefix),
        runKey(prefix, envelope.id),
        leaseKey(prefix, envelope.id),
        readyKey(prefix, envelope.queueName),
        delayedKey(prefix),
        eventsKey(prefix, envelope.id),
        wakeupsKey(prefix)
      ], [
        envelope.id,
        attempt,
        readyMember(envelope),
        priorityScore(envelope),
        new Date(retryEnvelope.availableAt).getTime(),
        retryEnvelope.availableAt,
        ready ? 1 : 0,
        JSON.stringify(eventFor('retry_scheduled', envelope, {
          attempt,
          availableAt: retryEnvelope.availableAt
        })),
        envelope.queueName,
        recovering ? 1 : 0
      ]);

      return frozenPlain({
        settled: settled === 1
      });
    },

    async heartbeat(envelope, {
      attempt,
      now = new Date()
    } = {}) {
      let timestamp = now instanceof Date ? now.toISOString() : String(now);
      let renewed = await runScript(heartbeatScript, [
        runningKey(prefix),
        runKey(prefix, envelope.id),
        leaseKey(prefix, envelope.id)
      ], [
        envelope.id,
        attempt,
        timestamp,
        60
      ]);

      return frozenPlain({
        renewed: renewed === 1
      });
    },

    async recordLog(envelope, log, {
      attempt
    } = {}) {
      return await recordEvidence(envelope, log, logsKey(prefix, envelope.id), attempt);
    },

    async recordSpan(envelope, span, {
      attempt
    } = {}) {
      return await recordEvidence(envelope, span, spansKey(prefix, envelope.id), attempt);
    },

    async recoveryCandidates() {
      let ids = await callRedis('SMEMBERS', runningKey(prefix));
      let candidates = [];

      for (let id of ids ?? []) {
        let keys = [
          runningKey(prefix),
          envelopeKey(prefix, id),
          runKey(prefix, id),
          leaseKey(prefix, id)
        ];
        let before = await runJsonScript(recoveryHeaderScript, keys, [id]);

        if (!before)
          continue;

        let [logs, spans, progress] = await Promise.all([
          readList(logsKey(prefix, id)),
          readList(spansKey(prefix, id)),
          readList(progressKey(prefix, id))
        ]);
        let after = await runJsonScript(recoveryHeaderScript, keys, [id]);

        if (!after || before.attempt !== after.attempt || before.status !== after.status)
          continue;

        candidates.push({
          ...after,
          logs,
          spans,
          progress
        });
      }

      return frozenPlain(candidates);
    },

    async promoteDelayed({
      now = new Date()
    } = {}) {
      let promoted = [];
      let batch;

      do {
        batch = await runJsonScript(promoteDelayedScript, [
          delayedKey(prefix),
          wakeupsKey(prefix)
        ], [
          prefix,
          new Date(now).getTime(),
          new Date(now).toISOString()
        ]);
        batch = Array.isArray(batch) ? batch : [];
        promoted.push(...batch);
      } while (batch.length === delayedPromotionBatchSize);

      return frozenPlain(promoted);
    },

    async nextAvailableAt() {
      let result = await callRedis('ZRANGE', delayedKey(prefix), '0', '0', 'WITHSCORES');

      if (!result?.[1])
        return undefined;

      return new Date(Number(result[1])).toISOString();
    },

    async waitForWork({
      signal,
      until,
      now = new Date()
    } = {}) {
      if (signal?.aborted)
        return frozenPlain({
          reason: 'aborted'
        });

      let timeout = '0';

      if (until) {
        let remainingMs = new Date(until).getTime() - new Date(now).getTime();

        if (remainingMs <= 0)
          return frozenPlain({
            reason: 'deadline'
          });

        timeout = String(remainingMs / 1_000);
      }

      let result;

      if (!signal) {
        waitRedis ??= await createWaitClient();
        let work = callWaitRedis('BLPOP', wakeupsKey(prefix), timeout);
        result = await work;
      } else {
        try {
          if (!waitRedis)
            waitRedis = await createWaitClient({ signal });
        } catch (error) {
          if (!signal.aborted)
            throw error;
        }

        if (signal.aborted) {
          await disconnectWaitClient();
          return frozenPlain({
            reason: 'aborted'
          });
        }

        result = await new Promise((resolve, reject) => {
          let aborting = false;
          let onAbort = () => {
            aborting = true;
            disconnectWaitClient().then(() => resolve(undefined), reject);
          };

          signal.addEventListener('abort', onAbort, {
            once: true
          });
          if (signal.aborted) {
            onAbort();
            return;
          }

          let work = callWaitRedis('BLPOP', wakeupsKey(prefix), timeout);
          work.then(value => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          }, error => {
            signal.removeEventListener('abort', onAbort);

            if (!aborting)
              reject(error);
          });
        });
      }

      if (signal?.aborted)
        return frozenPlain({
          reason: 'aborted'
        });

      if (!result)
        return frozenPlain({
          reason: 'deadline'
        });

      return frozenPlain({
        reason: 'work',
        queueName: result[1]
      });
    },

    async registerSchedule(job, {
      enabled,
      lastRunAt,
      nextRunAt
    } = {}) {
      let scheduleKeyValue = scheduleKey(prefix, job.schedule.key);
      await runScript(registerScheduleScript, [scheduleKeyValue], [JSON.stringify({
        key: job.schedule.key,
        jobName: job.name,
        cron: job.schedule.cron,
        timezone: job.schedule.timezone,
        enabled: enabled !== false,
        runOnStartup: job.schedule.runOnStartup === true,
        lastRunAt,
        nextRunAt
      })]);
    },

    async scheduleState(job) {
      let text = await callRedis('GET', scheduleKey(prefix, job.schedule.key));
      return text ? frozenPlain(JSON.parse(text)) : undefined;
    },

    async updateSchedule(job, values = {}) {
      let scheduleKeyValue = scheduleKey(prefix, job.schedule.key);
      await runScript(updateScheduleScript, [scheduleKeyValue], [JSON.stringify({
        key: job.schedule.key,
        jobName: job.name
      }), JSON.stringify(values)]);
    },

    async materializeSchedule(envelope, {
      slotId
    }) {
      return await enqueueEnvelope(envelope, { slotId });
    },

    async removeFinished(ids) {
      let removed = [];
      let missing = [];
      let skipped = [];

      for (let id of ids) {
        let result = await runJsonScript(removeFinishedScript, [
          envelopeKey(prefix, id),
          runKey(prefix, id),
          leaseKey(prefix, id),
          eventsKey(prefix, id),
          logsKey(prefix, id),
          spansKey(prefix, id),
          progressKey(prefix, id),
          runningKey(prefix),
          delayedKey(prefix)
        ], [
          id,
          prefix,
          finishedScheduleSlotTtlSeconds
        ]);

        if (result.status === 'removed')
          removed.push(id);
        else if (result.status === 'missing')
          missing.push(id);
        else
          skipped.push({
            id,
            reason: result.status
          });
      }

      return frozenPlain({
        removed,
        missing,
        skipped
      });
    },

    async cleanup() {
      closed = true;
      try {
        await disconnectWaitClient();
      } finally {
        if (ownsClient)
          await redis.quit?.();
      }
    }
  };
}
