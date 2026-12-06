import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createCricketJobs, createJobLedgerTable, createLocalQueueDriver, defineCricketApp, defineEndpoint, defineJob,
  localQueue, startCricketWorker, z
} from '../src/index.js';
import { createTestRuntime } from '../src/test/index.js';

let sqlite = {
  client: 'sqlite3',
  connection: { filename: ':memory:' },
  useNullAsDefault: true
};

test('database evidence follows the request across middleware and transactions', async t => {
  let events = [];
  let endpoint = defineEndpoint({
    method: 'GET',
    path: '/:count',
    params: z.object({ count: z.coerce.number().int() }),
    async handler({ input, services }) {
      await services.db.transaction(async trx => {
        for (let i = 0; i < input.params.count; i++) {
          await trx.raw("select 'private literal' as value");
        }
      });
      if (input.params.count > 1)
        await assert.rejects(services.db.raw('select * from private_missing_table'));
      return { done: true };
    }
  });
  let app = defineCricketApp({
    database: sqlite,
    domains: [{ name: 'database', endpoints: [endpoint] }],
    observability: {
      database: { slowQueryMs: 0, slowPoolMs: 600_000, maxSamples: 2 },
      observe: event => events.push(event)
    },
    setup: ({ db }) => ({ services: { db } }),
    middleware: [async (context, next) => {
      await context.services.db.raw('select ? as value', ['private binding']);
      return next(context);
    }]
  });

  let runtime = await createTestRuntime(app);
  t.after(runtime.cleanup);
  let [short, long] = await Promise.all([runtime.api.get('/1'), runtime.api.get('/2')]);
  assert.equal(short.status, 200);
  assert.equal(long.status, 200);
  let terminal = id => events.find(event => event.type === 'response.finished' && event.requestId === id);
  let shortDb = terminal(short.requestId).database;
  let longDb = terminal(long.requestId).database;
  assert.equal(shortDb.queryCount, 2);
  assert.equal(longDb.queryCount, 4);
  assert.equal(longDb.failedQueryCount, 1);
  assert.equal(shortDb.failedQueryCount, 0);
  assert.equal(longDb.poolAcquireCount, 3);
  assert.ok(longDb.poolWaitMs >= longDb.maxPoolWaitMs);
  assert.equal(longDb.samples.length, 2);
  assert.equal(longDb.samples[0].outcome, 'error');
  assert.match(longDb.samples[0].fingerprint, /^[0-9a-f]{16}$/);
  for (let secret of ['private binding', 'private literal', 'private_missing_table'])
    assert.ok(!JSON.stringify(longDb).includes(secret));
});

test('worker emits database activity with its job identity', async t => {
  let events = [];
  let driver = createLocalQueueDriver();
  let job = defineJob({
    name: 'reports.read',
    input: z.object({}),
    queue: localQueue({ name: 'reports' }),
    async run({ services }) {
      await services.db.raw('select 1');
      return { done: true };
    }
  });
  let app = defineCricketApp({
    database: sqlite,
    domains: [{ name: 'reports', jobs: [job] }],
    observability: { database: true, observe: event => events.push(event) },
    async setup({ db }) {
      await createJobLedgerTable(db);
      return { services: { db } };
    }
  });
  let worker = await startCricketWorker(app, { queues: { driver } });
  t.after(() => worker.cleanup());
  let { jobs } = await createCricketJobs({ queues: { driver } });
  await jobs.enqueue(job, {}, { requestId: 'originating-request' });
  assert.deepEqual(await worker.drain(), [{ done: true }]);
  let activity = events.find(event => event.type === 'database.activity');
  assert.equal(activity.jobName, 'reports.read');
  assert.equal(activity.requestId, 'originating-request');
  assert.match(activity.jobRunId, /^jobrun_/);
  assert.equal(activity.database.queryCount, 1);
});
