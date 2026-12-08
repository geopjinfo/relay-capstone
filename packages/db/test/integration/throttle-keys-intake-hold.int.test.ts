import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type ClaimContended,
  type ClaimOutcome,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-266 with REQ-385 (D-1764, D-1765): a held run's job keeps its throttle while parked, is
// admitted through its window once released, and a held throttled run that is cancelled ends done
// without ever counting a start.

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
      max: 6,
      applicationName: 'relay-throttle-hold:test',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), (ex) => createRepositories(ex, DEFAULT_SCOPE));
});
beforeEach(async () => {
  await db.pool.query(`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL,
    intake_held_at = NULL, throttle_key = NULL, throttle_limit = NULL, throttle_period_ms = NULL`);
  await db.pool.query('DELETE FROM workflow_intake_holds');
  await db.pool.query('DELETE FROM throttle_buckets');
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

type Keyed = ClaimOutcome | ClaimContended | null;

const tx = <T>(fn: (r: Repositories) => Promise<T>): Promise<T> =>
  uow.transaction(async (r) => ({ ok: true, v: await fn(r) })).then((x) => x.v);

const hold = () =>
  tx(async (r) => {
    await r.intakeHolds.lockWorkflow(wf);
    await r.intakeHolds.place(wf, 'usr_ops', 'vendor outage');
    return r.intakeHolds.holdReady(wf);
  });

const release = () =>
  tx(async (r) => {
    await r.intakeHolds.lockWorkflow(wf);
    await r.intakeHolds.remove(wf);
    return r.intakeHolds.releaseBatch(wf, 1_000);
  });

const claimKeyed = (owner: string): Promise<Keyed> =>
  tx((r) => r.jobs.claimKeyed(owner, 30_000, FEATURES));

/** A throttled run enqueued through the intake insert, held or not. */
async function throttledRun(held: boolean, key = 'vendor', limit = 2): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
  await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [id]);
  await db.pool.query('UPDATE runs SET required_features = $2 WHERE id = $1', [id, FEATURES]);
  await tx((r) =>
    r.jobs.enqueueAtIntake(id, 0, held, undefined, { key, limit, periodMs: HOUR_MS }),
  );
  return id;
}

async function job(runId: string) {
  const { rows } = await db.pool.query<{
    state: string;
    held: boolean;
    throttle_key: string | null;
    throttle_limit: number | null;
    throttle_period_ms: number | null;
  }>(
    `SELECT state, intake_held_at IS NOT NULL AS held, throttle_key, throttle_limit,
            throttle_period_ms FROM jobs WHERE run_id = $1`,
    [runId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no job for ${runId}`);
  return row;
}

async function bucketStarts(): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    `SELECT coalesce(sum(starts), 0)::int AS n FROM throttle_buckets WHERE throttle_key = 'vendor'`,
  );
  return rows[0]?.n ?? 0;
}

/** Waits out the last seconds of the current hour window, so a drain sees one window. */
async function awayFromWindowEdge(): Promise<void> {
  const { rows } = await db.pool.query<{ left_ms: string }>(
    `SELECT extract(epoch FROM date_bin($1 * interval '1 millisecond', now(),
              timestamptz '2000-01-01 00:00:00+00') + $1 * interval '1 millisecond' - now())
              * 1000 AS left_ms`,
    [HOUR_MS],
  );
  const left = Number(rows[0]?.left_ms ?? '0');
  if (left < 10_000) await new Promise((r) => setTimeout(r, left + 20));
}

/** Claims until nothing is offered, re-polling a contended claim as the worker does. */
async function drain(): Promise<string[]> {
  const admitted: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const c = await claimKeyed(`w${String(i)}`);
    if (c === null) return admitted;
    if (c.kind === 'claimed') admitted.push(c.lease.runId);
  }
  return admitted;
}

describe('throttle keys under an intake hold', () => {
  it('REQ-266: enqueueAtIntake parks a held run with its three throttle columns, and a hold keeps them', async () => {
    const held = await throttledRun(true);
    const ready = await throttledRun(false);
    expect(await job(held)).toEqual({
      state: 'parked',
      held: true,
      throttle_key: 'vendor',
      throttle_limit: 2,
      throttle_period_ms: HOUR_MS,
    });
    expect(await hold()).toBe(1);
    expect(await job(ready)).toMatchObject({ state: 'parked', held: true, throttle_key: 'vendor' });
    // Nothing held is admitted, so no start is counted.
    expect(await drain()).toEqual([]);
    expect(await bucketStarts()).toBe(0);
  });

  it('REQ-266: released held runs are admitted once per window, up to the limit', async () => {
    const ids = [await throttledRun(true), await throttledRun(true), await throttledRun(true)];
    expect(await release()).toEqual({ selected: 3, released: 3 });
    await awayFromWindowEdge();
    const admitted = await drain();
    expect(admitted).toHaveLength(2);
    expect(await bucketStarts()).toBe(2);
    const waiting = ids.filter((id) => !admitted.includes(id));
    expect(waiting).toHaveLength(1);
    expect(await job(waiting[0] ?? '')).toMatchObject({
      state: 'ready',
      held: false,
      throttle_key: 'vendor',
    });
  }, 20_000);

  it('REQ-266: a held throttled run cancelled before release ends done, keeps its throttle and counts no start (C3c)', async () => {
    const id = await throttledRun(true);
    const ended = await tx(async (r) => {
      await r.jobs.lockForUpdate(id);
      return r.jobs.endUnleased(id);
    });
    expect(ended).toBe(true);
    expect(await job(id)).toEqual({
      state: 'done',
      held: true,
      throttle_key: 'vendor',
      throttle_limit: 2,
      throttle_period_ms: HOUR_MS,
    });
    expect(await release()).toEqual({ selected: 0, released: 0 });
    expect(await bucketStarts()).toBe(0);
  });
});
