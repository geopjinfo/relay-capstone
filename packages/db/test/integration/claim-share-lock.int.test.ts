import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type ClaimOutcome,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-585 (D-1932): the demo's order reset leaves runs parked for an approval out of its check,
// because an approved run sends again only after a claim, and every claim writes `runs`, which
// the reset's SHARE lock holds back. These pin that write.
let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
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
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A run whose approval was just decided: still `waiting_approval`, its job `ready`. */
async function approvedRun(): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query(`UPDATE runs SET status = 'waiting_approval' WHERE id = $1`, [id]);
  return id;
}

/** Runs `claim` while another connection holds the reset's lock, and releases it after 300 ms. */
async function underResetLock<T>(claim: () => Promise<T>): Promise<{ early: boolean; out: T }> {
  const lock = await db.pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE runs IN SHARE MODE');
    let done = false;
    const pending = claim().then((out) => {
      done = true;
      return out;
    });
    await new Promise((r) => setTimeout(r, 300));
    const early = done;
    await lock.query('COMMIT');
    return { early, out: await pending };
  } finally {
    lock.release();
  }
}

describe('REQ-585: a claim waits for the order reset', () => {
  it('REQ-585: claimNext of an approved run waits for a share lock on runs', async () => {
    const id = await approvedRun();
    const { early, out } = await underResetLock(() =>
      uow.transaction(async (r) => ({ ok: true, c: await r.jobs.claimNext('w1', 5_000) })),
    );
    expect(early).toBe(false);
    const claimed: ClaimOutcome | null = out.c;
    expect(claimed?.lease.runId).toBe(id);
  });

  it('REQ-585: claimBatch of an approved run waits for a share lock on runs', async () => {
    const id = await approvedRun();
    const { early, out } = await underResetLock(() =>
      uow.transaction(async (r) => ({ ok: true, c: await r.jobs.claimBatch('w1', 5_000, 5) })),
    );
    expect(early).toBe(false);
    expect(out.c.map((c) => c.lease.runId)).toEqual([id]);
  });
});
