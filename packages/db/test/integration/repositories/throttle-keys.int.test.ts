import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type ClaimContended,
  type ClaimOutcome,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-266 (D-1697, D-1698): the keyed claim admits at most `limit` starts of a throttle key per
// window and holds the rest in the queue untouched.
let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;

const FEATURES = ['concurrency_keys', 'throttle_keys'];
const HOUR_MS = 3_600_000;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 8,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  wf = await insertWorkflow(db.pool);
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL,
                     throttle_key = NULL, throttle_limit = NULL, throttle_period_ms = NULL`,
  );
  await db.pool.query('DELETE FROM throttle_buckets');
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

type Keyed = ClaimOutcome | ClaimContended | null;

async function throttledRun(
  key: string,
  limit: number,
  periodMs: number,
  runAtOffsetMs = 0,
): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs });
  await db.pool.query(
    `UPDATE jobs SET throttle_key = $2, throttle_limit = $3, throttle_period_ms = $4
      WHERE run_id = $1`,
    [id, key, limit, periodMs],
  );
  await db.pool.query('UPDATE runs SET required_features = $2 WHERE id = $1', [id, FEATURES]);
  return id;
}

const claimKeyed = (owner = 'w1', features = FEATURES): Promise<Keyed> =>
  uow
    .transaction(async (r) => ({ ok: true, c: await r.jobs.claimKeyed(owner, 30_000, features) }))
    .then((x) => x.c);

function claimedRun(c: Keyed): string {
  if (c === null || c.kind !== 'claimed')
    throw new Error(`expected a claim, got ${JSON.stringify(c)}`);
  return c.lease.runId;
}

/** Claims until the queue offers nothing, re-polling a contended claim as the worker does. */
async function drain(owner: string, admitted: string[]): Promise<void> {
  for (;;) {
    const c = await claimKeyed(owner);
    if (c === null) return;
    if (c.kind === 'claimed') admitted.push(c.lease.runId);
  }
}

async function jobOf(runId: string) {
  const { rows } = await db.pool.query<{
    state: string;
    run_at: Date;
    throttle_key: string | null;
    claims: number;
  }>('SELECT state, run_at, throttle_key, claims FROM jobs WHERE run_id = $1', [runId]);
  const row = rows[0];
  if (row === undefined) throw new Error(`no job ${runId}`);
  return row;
}

/** Waits until the current window of `periodMs` has at least `minLeftMs` to run. */
async function awayFromWindowEdge(periodMs: number, minLeftMs: number): Promise<void> {
  const { rows } = await db.pool.query<{ left_ms: string }>(
    `SELECT extract(epoch FROM date_bin($1 * interval '1 millisecond', now(),
              timestamptz '2000-01-01 00:00:00+00') + $1 * interval '1 millisecond' - now())
              * 1000 AS left_ms`,
    [periodMs],
  );
  const left = Number(rows[0]?.left_ms ?? '0');
  if (left < minLeftMs) await new Promise((r) => setTimeout(r, left + 20));
}

describe('throttled claim', () => {
  it('REQ-266: four concurrent claimers admit exactly the limit of one key per window', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const runs: string[] = [];
    for (let i = 0; i < 10; i += 1)
      runs.push(await throttledRun('vendor-a', 3, HOUR_MS, -10_000 + i));
    const admitted: string[] = [];
    await Promise.all(['w1', 'w2', 'w3', 'w4'].map((w) => drain(w, admitted)));
    expect(admitted).toHaveLength(3);
    expect(new Set(admitted).size).toBe(3);
    expect(runs).toEqual(expect.arrayContaining(admitted));
    const { rows } = await db.pool.query<{ starts: number }>(
      `SELECT starts FROM throttle_buckets WHERE throttle_key = 'vendor-a'`,
    );
    expect(rows).toEqual([{ starts: 3 }]);
  });

  it('REQ-266: a held job stays ready and due with its run_at and throttle untouched', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const first = await throttledRun('vendor-b', 1, HOUR_MS, -2_000);
    const held = await throttledRun('vendor-b', 1, HOUR_MS, -1_000);
    const before = await jobOf(held);
    expect(claimedRun(await claimKeyed())).toBe(first);
    expect(await claimKeyed()).toBeNull();
    const after = await jobOf(held);
    expect(after).toEqual({ ...before, state: 'ready' });
    expect(after.throttle_key).toBe('vendor-b');
    // No step was written for it, and its run is still queued.
    const steps = await db.pool.query('SELECT 1 FROM steps WHERE run_id = $1', [held]);
    expect(steps.rowCount).toBe(0);
    const run = await db.pool.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [
      held,
    ]);
    expect(run.rows[0]?.status).toBe('queued');
  });

  it('REQ-266: another key is claimed past a full one', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const hot = await throttledRun('hot', 1, HOUR_MS, -5_000);
    await throttledRun('hot', 1, HOUR_MS, -4_000);
    await throttledRun('hot', 1, HOUR_MS, -3_000);
    const cold = await throttledRun('cold', 1, HOUR_MS, -1_000);
    const plain = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 0 });
    expect(claimedRun(await claimKeyed())).toBe(hot);
    expect(claimedRun(await claimKeyed())).toBe(cold);
    expect(claimedRun(await claimKeyed())).toBe(plain);
    expect(await claimKeyed()).toBeNull();
  });

  it('REQ-266: the next window admits the held job', async () => {
    await awayFromWindowEdge(2_000, 1_500);
    await throttledRun('two-seconds', 1, 2_000, -2_000);
    const held = await throttledRun('two-seconds', 1, 2_000, -1_000);
    claimedRun(await claimKeyed());
    expect(await claimKeyed()).toBeNull();
    await new Promise((r) => setTimeout(r, 2_100));
    expect(claimedRun(await claimKeyed())).toBe(held);
  });

  it('REQ-266: admission clears the throttle, so a resumed run is never throttled again', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const run = await throttledRun('once', 1, HOUR_MS, -1_000);
    const lease = await claimKeyed();
    if (lease === null || lease.kind !== 'claimed') throw new Error('expected a claim');
    expect(lease.lease.runId).toBe(run);
    expect((await jobOf(run)).throttle_key).toBeNull();
    // A delay or approval puts the same job back to ready while the window is full.
    await uow.transaction(async (r) => {
      await r.jobs.release(lease.lease, 0);
      return { ok: true };
    });
    const { rows } = await db.pool.query<{ starts: number }>('SELECT starts FROM throttle_buckets');
    expect(rows).toEqual([{ starts: 1 }]);
    expect(claimedRun(await claimKeyed())).toBe(run);
    // Not counted again.
    const again = await db.pool.query<{ starts: number }>('SELECT starts FROM throttle_buckets');
    expect(again.rows).toEqual([{ starts: 1 }]);
  });

  it('REQ-266: a claim that finds the throttle key locked is contended and counts nothing', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const run = await throttledRun('locked', 5, HOUR_MS, -1_000);
    const holder = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('relay.throttle:' || 'ws_default' || ':' || 'locked', 0))`,
      );
      expect(await claimKeyed()).toEqual({ kind: 'contended' });
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
    expect((await jobOf(run)).state).toBe('ready');
    expect((await db.pool.query('SELECT 1 FROM throttle_buckets')).rowCount).toBe(0);
    expect(claimedRun(await claimKeyed())).toBe(run);
  });

  it('REQ-266: a claim that finds the window filled since its probe is contended and leases nothing', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const run = await throttledRun('raced', 2, HOUR_MS, -1_000);
    // Another admission fills the window but hasn't committed, so the probe still sees room; the
    // count then waits on that row and, once it commits, finds it full.
    const holder = await db.pool.connect();
    let claim: Promise<Keyed> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query(
        `INSERT INTO throttle_buckets (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
         SELECT 'ws_default', 'raced', 3600000, s, s + interval '1 hour', 2
           FROM (SELECT date_bin('1 hour', now(), timestamptz '2000-01-01 00:00:00+00') AS s) w`,
      );
      claim = claimKeyed();
      // Long enough for the claim to reach the count and wait on the uncommitted row.
      await new Promise((r) => setTimeout(r, 300));
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
    expect(await claim).toEqual({ kind: 'contended' });
    const job = await jobOf(run);
    expect(job).toMatchObject({ state: 'ready', throttle_key: 'raced', claims: 0 });
    const { rows } = await db.pool.query<{ starts: number }>(
      `SELECT starts FROM throttle_buckets WHERE throttle_key = 'raced'`,
    );
    expect(rows).toEqual([{ starts: 2 }]);
    // The next poll's map sees the full window and skips the job.
    expect(await claimKeyed()).toBeNull();
  });

  it('REQ-266: an admission sweeps windows ended over a minute ago and keeps the rest', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    await db.pool.query(
      `INSERT INTO throttle_buckets (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
       VALUES ('ws_default', 'old', 60000, now() - interval '3 minutes', now() - interval '2 minutes', 4),
              ('ws_other', 'old', 60000, now() - interval '3 minutes', now() - interval '2 minutes', 4),
              ('ws_default', 'recent', 60000, now() - interval '90 seconds', now() - interval '30 seconds', 2)`,
    );
    await throttledRun('fresh', 1, HOUR_MS, -1_000);
    claimedRun(await claimKeyed());
    const { rows } = await db.pool.query<{ throttle_key: string }>(
      'SELECT throttle_key FROM throttle_buckets ORDER BY throttle_key',
    );
    expect(rows.map((r) => r.throttle_key)).toEqual(['fresh', 'recent']);
  });

  it('REQ-266: a key with another period is counted in its own windows', async () => {
    await awayFromWindowEdge(HOUR_MS, 3_000);
    const first = await throttledRun('shared', 1, HOUR_MS, -3_000);
    await throttledRun('shared', 1, HOUR_MS, -2_000);
    const longer = await throttledRun('shared', 1, 2 * HOUR_MS, -1_000);
    const admitted: string[] = [];
    await drain('w1', admitted);
    expect(admitted).toEqual([first, longer]);
  });

  it('REQ-266: the jobs check refuses a leased job that still carries a throttle, or half a throttle', async () => {
    const run = await throttledRun('checked', 1, HOUR_MS);
    await expect(
      db.pool.query(
        `UPDATE jobs SET state = 'leased', lease_owner = 'x',
                         lease_expires_at = now() + interval '1 minute' WHERE run_id = $1`,
        [run],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'jobs_throttle_check' });
    await expect(
      db.pool.query('UPDATE jobs SET throttle_period_ms = NULL WHERE run_id = $1', [run]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'jobs_throttle_check' });
    await expect(
      db.pool.query('UPDATE jobs SET throttle_period_ms = 999 WHERE run_id = $1', [run]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'jobs_throttle_check' });
  });

  it('REQ-266: a worker without throttle_keys never claims a throttled run', async () => {
    await throttledRun('gated', 5, HOUR_MS, -1_000);
    expect(await claimKeyed('w1', ['concurrency_keys'])).toBeNull();
    const next = await uow.transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext('w1', 30_000, ['concurrency_keys']),
    }));
    expect(next.c).toBeNull();
  });

  it('REQ-266: enqueue stores the throttle, and the bucket check holds the window to its period', async () => {
    const id = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [id]);
    await uow.transaction(async (r) => {
      await r.jobs.enqueue(id, 0, undefined, { key: 'cust-1', limit: 10, periodMs: 60_000 });
      return { ok: true };
    });
    const { rows } = await db.pool.query(
      'SELECT throttle_key, throttle_limit, throttle_period_ms, concurrency_key FROM jobs WHERE run_id = $1',
      [id],
    );
    expect(rows).toEqual([
      {
        throttle_key: 'cust-1',
        throttle_limit: 10,
        throttle_period_ms: 60_000,
        concurrency_key: null,
      },
    ]);
    await expect(
      db.pool.query(
        `INSERT INTO throttle_buckets (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
         VALUES ('ws_default', 'k', 60000, now(), now() + interval '2 minutes', 1)`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
