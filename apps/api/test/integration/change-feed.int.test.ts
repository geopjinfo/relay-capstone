import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type Kysely } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createRunEventRepository,
  createUnitOfWork,
  type Database,
  type Repositories,
  type RunEvent,
} from '@relay/db';
import type { Lease } from '@relay/engine';
import {
  createChangeFeedRelay,
  type ChangeFeedConsumer,
  type ChangeFeedRelay,
} from '../../src/services/change-feed-service.js';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';
import { worker } from '../support/pause.js';

// REQ-235 drill, D-335: the relay is stopped across an approval, a completion, a failure and a
// cancel, then restarted; every transition reaches the consumer once, in order. Then the same
// with the relay's connection killed mid-batch, and with two relays racing on one cursor.

type DrillRepos = Repositories & { readonly raw: Kysely<Database> };

let h: ApiHarness;
const pools: pg.Pool[] = [];
const relays: ChangeFeedRelay[] = [];
const errors: unknown[] = [];

beforeAll(async () => {
  h = await startApi();
  await h.seed();
  // What the consumer wrote, in the consumer's transaction. A second delivery of one event
  // breaks the unique key and fails the batch, which the test sees in `errors`.
  await h.tdb.pool.query(`
    CREATE TABLE feed_drill (
      n         bigserial PRIMARY KEY,
      consumer  text NOT NULL,
      run_id    text NOT NULL,
      seq       integer NOT NULL,
      to_status text NOT NULL,
      UNIQUE (consumer, run_id, seq)
    )`);
});
beforeEach(() => {
  errors.length = 0;
});
afterAll(async () => {
  await Promise.all(relays.map((r) => r.stop()));
  await Promise.all(pools.map((p) => p.end()));
  await h.close();
});

const JSON_TYPE = { 'content-type': 'application/json' };

/** A consumer that records each event in feed_drill; `before` runs first in its transaction. */
function recorder(
  name: string,
  before?: (repos: DrillRepos) => Promise<void>,
): ChangeFeedConsumer<DrillRepos> {
  return {
    name,
    async handle(events: readonly RunEvent[], repos) {
      await before?.(repos);
      for (const e of events) {
        await sql`INSERT INTO feed_drill (consumer, run_id, seq, to_status)
                  VALUES (${name}, ${e.runId}, ${e.seq}, ${e.toStatus})`.execute(repos.raw);
      }
    },
  };
}

/** A relay on its own pool, as a separate api process would have. */
function relay(consumer: ChangeFeedConsumer<DrillRepos>): ChangeFeedRelay {
  const pool = createPool(
    {
      connectionString: h.tdb.url,
      max: 2,
      applicationName: 'relay-api:feed',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pools.push(pool);
  const db = createDb(pool);
  const r = createChangeFeedRelay<DrillRepos>({
    uow: createUnitOfWork(db, (ex) => ({ ...createRepositories(ex), raw: ex })),
    events: createRunEventRepository(db),
    consumers: [consumer],
    pollMs: 20,
    batchSize: 3,
    retention: { olderThanSeconds: 3_600, everyMs: 60_000, batch: 100 },
    log: {
      warn: () => undefined,
      error: (obj) => {
        errors.push(obj);
      },
    },
  });
  relays.push(r);
  return r;
}

async function trigger(workflow: string, input: Record<string, unknown>): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input }),
  });
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}
const expenseRun = () =>
  trigger('wf_expense_approval', { employee_email: 'dev1@example.com', amount_usd: 250 });
const slowRun = () => trigger('wf_slow_fulfillment', { order_id: 'ord_1' });

/** The worker's claim of `runId`, due now even if an earlier claim pushed it out. */
async function claim(runId: string): Promise<Lease> {
  await h.tdb.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
  return worker(h.db).claim(runId);
}

/** A worker checkpoint that ends the run with `status`. */
async function end(lease: Lease, status: 'succeeded' | 'failed'): Promise<void> {
  const uow = createUnitOfWork(h.db, createRepositories);
  await uow.transaction(async (r) => {
    await r.jobs.fence(lease);
    await r.runs.advance(lease, {
      status,
      ...(status === 'failed'
        ? { error: { code: 'step_failed', message: 'drill', node_id: 'send' } }
        : {}),
    });
    await r.jobs.finish(lease);
    return { ok: true };
  });
}

/** The statuses `consumer` recorded for `runId`, in the order it recorded them. */
async function recorded(consumer: string, runId: string): Promise<[number, string][]> {
  const res = await h.tdb.pool.query<{ seq: number; to_status: string }>(
    'SELECT seq, to_status FROM feed_drill WHERE consumer = $1 AND run_id = $2 ORDER BY n',
    [consumer, runId],
  );
  return res.rows.map((r) => [r.seq, r.to_status]);
}

/** Every status change the database holds for `runId`, the ground truth. */
async function truth(runId: string): Promise<[number, string][]> {
  const res = await h.tdb.pool.query<{ seq: number; to_status: string }>(
    'SELECT seq, to_status FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
  return res.rows.map((r) => [r.seq, r.to_status]);
}

async function caughtUp(consumer: string, runIds: readonly string[]): Promise<void> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    let done = true;
    for (const runId of runIds) {
      if ((await recorded(consumer, runId)).length < (await truth(runId)).length) done = false;
    }
    if (done) return;
    if (Date.now() > deadline) throw new Error(`${consumer} did not catch up`);
    await sleep(25);
  }
}

describe('change feed drill', { timeout: 120_000 }, () => {
  it('REQ-235: a relay stopped across an approval, a completion, a failure and a cancel delivers each transition once, in order, after restart', async () => {
    const consumer = recorder('drill');
    const first = relay(consumer);
    // The first pass makes the cursor, at the head: a new consumer sees only what follows.
    await first.tick();
    first.start();
    const approved = await expenseRun();
    const rejected = await expenseRun();
    const failed = await slowRun();
    const cancelled = await slowRun();
    const runs = [approved, rejected, failed, cancelled];
    await caughtUp('drill', runs);
    await first.stop();

    // Everything below happens with no relay running.
    await worker(h.db).pause(await claim(approved), 'apr_drill_ok');
    await worker(h.db).pause(await claim(rejected), 'apr_drill_no');
    for (const [id, verb] of [
      ['apr_drill_ok', 'approve'],
      ['apr_drill_no', 'reject'],
    ] as const) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/approvals/${id}/${verb}`,
        headers: { ...AUTH, ...JSON_TYPE },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    await end(await claim(approved), 'succeeded');
    await end(await claim(failed), 'failed');
    const cancel = await h.app.inject({
      method: 'POST',
      url: `/runs/${cancelled}/cancel`,
      headers: { ...AUTH, ...JSON_TYPE },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);

    const before = await Promise.all(runs.map((r) => recorded('drill', r)));
    expect(before.every((r) => r.length === 1)).toBe(true);

    // The restart: a new relay, a new pool, the stored cursor.
    const restarted = relay(consumer);
    restarted.start();
    await caughtUp('drill', runs);
    await restarted.stop();

    expect(await recorded('drill', approved)).toEqual([
      [1, 'queued'],
      [2, 'running'],
      [3, 'waiting_approval'],
      [4, 'running'],
      [5, 'succeeded'],
    ]);
    expect(await recorded('drill', rejected)).toEqual([
      [1, 'queued'],
      [2, 'running'],
      [3, 'waiting_approval'],
      [4, 'cancelled'],
    ]);
    expect(await recorded('drill', failed)).toEqual([
      [1, 'queued'],
      [2, 'running'],
      [3, 'failed'],
    ]);
    expect(await recorded('drill', cancelled)).toEqual([
      [1, 'queued'],
      [2, 'cancelled'],
    ]);
    for (const r of runs) expect(await recorded('drill', r)).toEqual(await truth(r));
    expect(errors).toEqual([]);
  });

  it('REQ-235: a relay whose connection dies mid-batch loses nothing and repeats nothing', async () => {
    let kills = 2;
    const consumer = recorder('killed', async (repos) => {
      if (kills === 0) return;
      kills -= 1;
      // The batch's own backend goes away mid-statement, as when the api is killed -9 or the
      // link drops: the transaction is lost with its writes and the cursor move.
      await sql`SELECT pg_terminate_backend(pg_backend_pid())`.execute(repos.raw);
    });
    const r = relay(consumer);
    // The first pass makes the cursor, at the head: a new consumer sees only what follows.
    await r.tick();
    const runs = [await slowRun(), await slowRun(), await expenseRun()];
    await end(await claim(runs[0] ?? ''), 'failed');
    r.start();
    await caughtUp('killed', runs);
    expect(kills).toBe(0);
    await r.stop();
    expect(errors.length).toBeGreaterThanOrEqual(2);
    for (const run of runs) expect(await recorded('killed', run)).toEqual(await truth(run));
  });

  it('REQ-235: two relays on one cursor deliver every transition once, in order, while runs change', async () => {
    const consumer = recorder('pair');
    const a = relay(consumer);
    const b = relay(consumer);
    await a.tick();
    a.start();
    b.start();
    const runs: string[] = [];
    for (let i = 0; i < 8; i++) {
      const id = await slowRun();
      runs.push(id);
      if (i % 2 === 0) await end(await claim(id), i % 4 === 0 ? 'succeeded' : 'failed');
    }
    await caughtUp('pair', runs);
    await Promise.all([a.stop(), b.stop()]);
    for (const run of runs) expect(await recorded('pair', run)).toEqual(await truth(run));
    expect(errors).toEqual([]);
    const dupes = await h.tdb.pool.query(
      `SELECT run_id, seq FROM feed_drill WHERE consumer = 'pair' GROUP BY 1, 2 HAVING count(*) > 1`,
    );
    expect(dupes.rows).toEqual([]);
  });

  it('REQ-235: a new consumer starts at the head, not at the first event ever written', async () => {
    const old = await slowRun();
    // Wait until the head is past `old`, which another file's open transaction can delay.
    const events = createRunEventRepository(h.db);
    const oldAt = await h.tdb.pool.query<{ x: string }>(
      'SELECT xact_id::text AS x FROM run_events WHERE run_id = $1',
      [old],
    );
    const deadline = Date.now() + 30_000;
    while (BigInt((await events.head()).xactId) < BigInt(oldAt.rows[0]?.x ?? '0')) {
      if (Date.now() > deadline) throw new Error('head never passed the old run');
      await sleep(25);
    }
    const r = relay(recorder('late'));
    expect(await r.tick()).toBe(0);
    const fresh = await slowRun();
    r.start();
    await caughtUp('late', [fresh]);
    expect(await recorded('late', old)).toEqual([]);
  });
});
