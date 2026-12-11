import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';

let db: TestDatabase;
let pool: { end(): Promise<void> };
let leases: LeaseService;
let uow: UnitOfWork<Repositories>;
let wf: string;

beforeAll(async () => {
  db = await createTestDatabase();
  const p = createPool(
    {
      connectionString: db.url,
      max: 3,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pool = p;
  uow = createUnitOfWork(createDb(p), createRepositories);
  leases = createLeaseService(
    uow,
    { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log: pino({ level: 'silent' }) },
  );
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A run whose reclaim count is at the cap, with an open dispatching step and a lapsed lease. */
async function runAtCap(lastError: string | null): Promise<string> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query(
    `UPDATE runs SET status = 'running', started_at = now(), reclaim_count = 10 WHERE id = $1`,
    [runId],
  );
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, attempt, idempotency_key)
     VALUES ($1, 1, 'ship', 'order_action', 'dispatching', 1, $1 || ':1')`,
    [runId],
  );
  await db.pool.query(
    `UPDATE jobs SET state = 'leased', lease_owner = 'dead', lease_expires_at = now() - interval '1 second',
                     lease_version = 3, last_error = $2
      WHERE run_id = $1`,
    [runId, lastError],
  );
  return runId;
}

async function readFailed(runId: string) {
  const run = await db.pool.query<{
    status: string;
    reclaim_count: number;
    error: { code: string; message: string } | null;
    finished: boolean;
  }>(
    'SELECT status, reclaim_count, error, finished_at IS NOT NULL AS finished FROM runs WHERE id = $1',
    [runId],
  );
  const step = await db.pool.query<{ status: string; code: string | null }>(
    `SELECT status, error->>'code' AS code FROM steps WHERE run_id = $1`,
    [runId],
  );
  return { run: run.rows[0], step: step.rows[0], job: await readJob(db.pool, runId) };
}

describe('reclaim cap', () => {
  it('REQ-645: checks the cap for both reclaimed and ready jobs in a batch', async () => {
    const expired = await runAtCap(null);
    const released = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('UPDATE runs SET reclaim_count = 11 WHERE id = $1', [released]);
    const allowed = await insertQueuedRun(db.pool, { workflowId: wf });
    expect((await leases.claimMany(3)).map((lease) => lease.runId)).toEqual([allowed]);
    for (const runId of [expired, released]) {
      const after = await readFailed(runId);
      expect(after.run).toMatchObject({
        status: 'failed',
        reclaim_count: 11,
        error: { code: 'max_reclaims_exceeded' },
      });
      expect(after.job.state).toBe('done');
    }
  });

  it('REQ-645: a batch of only capped jobs claims again instead of idling', async () => {
    const expired = await runAtCap(null);
    const released = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('UPDATE runs SET reclaim_count = 11 WHERE id = $1', [released]);
    const allowed = await insertQueuedRun(db.pool, { workflowId: wf });
    // The first batch of two takes exactly the capped pair, so the runnable job needs a retry.
    expect((await leases.claimMany(2)).map((lease) => lease.runId)).toEqual([allowed]);
    for (const runId of [expired, released]) {
      expect((await readFailed(runId)).job.state).toBe('done');
    }
  });

  it('REQ-645: on a slow connection, every runnable lease in a batch with capped jobs is still live when handed out', async () => {
    const capped = await runAtCap(null);
    const allowed = await insertQueuedRun(db.pool, { workflowId: wf });
    const alsoAllowed = await insertQueuedRun(db.pool, { workflowId: wf });
    // Every transaction after the claim starts late; serial renewals would let the first lease lapse.
    let calls = 0;
    const slow: UnitOfWork<Repositories> = {
      async transaction(fn) {
        if (calls++ > 0) await sleep(1_200);
        return uow.transaction(fn);
      },
    };
    const service = createLeaseService(
      slow,
      { owner: 'w-slow', leaseMs: 1_000, heartbeatMs: 250, maxReclaims: 10 },
      { log: pino({ level: 'silent' }) },
    );
    const claimed = await service.claimMany(3);
    expect(claimed.map((lease) => lease.runId)).toEqual([allowed, alsoAllowed]);
    const { rows } = await db.pool.query<{ run_id: string; live: boolean }>(
      `SELECT run_id, lease_expires_at > now() AS live
         FROM jobs
        WHERE run_id = ANY($1::text[]) AND lease_owner = 'w-slow'
        ORDER BY run_id`,
      [claimed.map((lease) => lease.runId).sort()],
    );
    expect(rows).toEqual(
      claimed
        .map((lease) => ({ run_id: lease.runId, live: true }))
        .sort((a, b) => a.run_id.localeCompare(b.run_id)),
    );
    expect((await readFailed(capped)).job.state).toBe('done');
  });

  it('REQ-058: a claim that takes the run past MAX_RECLAIMS ends it failed and runs nothing', async () => {
    const runId = await runAtCap(null);
    expect(await leases.claim()).toBeNull();
    const after = await readFailed(runId);
    expect(after.run).toMatchObject({
      status: 'failed',
      reclaim_count: 11,
      finished: true,
      error: { code: 'max_reclaims_exceeded' },
    });
    expect(after.step).toEqual({ status: 'failed', code: 'max_reclaims_exceeded' });
    expect(after.job).toMatchObject({ state: 'done', leaseOwner: null });
  });

  it('REQ-072: the cap names the last runner error in the run error message', async () => {
    const runId = await runAtCap('internal_error: boom');
    expect(await leases.claim()).toBeNull();
    const after = await readFailed(runId);
    expect(after.run?.error?.message).toMatch(/last error: internal_error: boom$/);
  });

  it('REQ-058: a run at the cap but not over it is still claimed', async () => {
    const runId = await runAtCap(null);
    await db.pool.query('UPDATE runs SET reclaim_count = 9 WHERE id = $1', [runId]);
    expect(await leases.claim()).toMatchObject({ runId, reclaimed: true });
  });
  it('REQ-072: a poison-released run past the cap is ended on a normal claim, not only on a reclaim', async () => {
    const runId = await runAtCap('internal_error: boom');
    // The poison path: the job was released ready and the release itself took the count past 10.
    await db.pool.query(
      `UPDATE jobs SET state = 'ready', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = $1`,
      [runId],
    );
    await db.pool.query('UPDATE runs SET reclaim_count = 11 WHERE id = $1', [runId]);
    expect(await leases.claim()).toBeNull();
    const after = await readFailed(runId);
    expect(after.run).toMatchObject({ status: 'failed', reclaim_count: 11 });
    expect(after.run?.error?.message).toMatch(/last error: internal_error: boom$/);
  });

  it('REQ-058: a capped run with no open step still ends failed with its job done', async () => {
    const runId = await runAtCap(null);
    await db.pool.query('DELETE FROM steps WHERE run_id = $1', [runId]);
    expect(await leases.claim()).toBeNull();
    const after = await readFailed(runId);
    expect(after.run).toMatchObject({ status: 'failed', finished: true });
    expect(after.step).toBeUndefined();
    expect(after.job).toMatchObject({ state: 'done' });
  });

  it('REQ-072: a drain release hands the run back without wiping its last runner error', async () => {
    const runId = await runAtCap('internal_error: boom');
    await db.pool.query('UPDATE runs SET reclaim_count = 0 WHERE id = $1', [runId]);
    const lease = await leases.claim();
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    await leases.release(lease, 0);
    const job = await db.pool.query<{ state: string; e: string | null }>(
      'SELECT state, last_error AS e FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(job.rows[0]).toEqual({ state: 'ready', e: 'internal_error: boom' });
  });
});
