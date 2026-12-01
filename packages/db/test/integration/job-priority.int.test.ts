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

// REQ-265 (D-404): a job's priority credit moves its run_at earlier, so it is claimed ahead of
// older due work, but it never becomes due early.
const CREDIT_MS = 60_000;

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

/** A normal run whose job has been due for `agoMs`. */
const normal = (agoMs: number) =>
  insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -agoMs });

/** A run enqueued now through the repository, with `credit` ms of priority. */
async function enqueued(credit: number): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [id]);
  await uow.transaction(async (r) => {
    await r.jobs.enqueue(id, credit);
    return { ok: true };
  });
  return id;
}

async function claim(): Promise<ClaimOutcome | null> {
  const out = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w1', 5_000),
  }));
  return out.c;
}

const due = () =>
  uow.transaction(async (r) => ({ ok: true, n: await r.jobs.dueReadyUpTo(100) })).then((x) => x.n);

describe('priority as a run_at offset (REQ-265)', () => {
  it('REQ-265: a high-priority run is claimed ahead of older due work, and its wait excludes the credit', async () => {
    const older = await normal(5_000);
    const high = await enqueued(CREDIT_MS);
    const first = await claim();
    expect(first?.lease.runId).toBe(high);
    // It waited a moment, not the 60 s its run_at suggests.
    expect(first?.waitedMs).toBeLessThan(2_000);
    expect((await claim())?.lease.runId).toBe(older);
  });

  it('REQ-265: without credit, enqueue keeps arrival order as in v1', async () => {
    const older = await normal(5_000);
    await enqueued(0);
    expect((await claim())?.lease.runId).toBe(older);
  });

  it('REQ-265: the credit survives a release with no delay, so the run stays ahead at its next step', async () => {
    const high = await enqueued(CREDIT_MS);
    const c = await claim();
    if (c === null) throw new Error('nothing claimed');
    const older = await normal(10_000);
    await uow.transaction(async (r) => {
      await r.jobs.release(c.lease, 0);
      return { ok: true };
    });
    expect((await claim())?.lease.runId).toBe(high);
    expect((await claim())?.lease.runId).toBe(older);
  });

  it('REQ-265: a delay is never cut short by the credit, and the admission count waits for it too', async () => {
    const high = await enqueued(CREDIT_MS);
    const c = await claim();
    if (c === null) throw new Error('nothing claimed');
    await uow.transaction(async (r) => {
      await r.jobs.release(c.lease, 1_500);
      return { ok: true };
    });
    // Its run_at is now about 58.5 s in the past, but it is due only in 1.5 s.
    expect(await claim()).toBeNull();
    expect(await due()).toBe(0);
    await new Promise((r) => setTimeout(r, 1_700));
    expect(await due()).toBe(1);
    expect((await claim())?.lease.runId).toBe(high);
  });

  it('REQ-265: a parked run made ready again keeps its credit', async () => {
    const high = await enqueued(CREDIT_MS);
    const c = await claim();
    if (c === null) throw new Error('nothing claimed');
    await uow.transaction(async (r) => {
      await r.jobs.park(c.lease);
      return { ok: true };
    });
    const older = await normal(10_000);
    await uow.transaction(async (r) => ({ ok: true, x: await r.jobs.markReady(high) }));
    expect((await claim())?.lease.runId).toBe(high);
    expect((await claim())?.lease.runId).toBe(older);
  });

  it('REQ-265: a retry after an error, then a cancel making it due now, keep the credit', async () => {
    const high = await enqueued(CREDIT_MS);
    const c = await claim();
    if (c === null) throw new Error('nothing claimed');
    await uow.transaction(async (r) => {
      await r.jobs.releaseAfterError(c.lease, 30_000, 'upstream 503');
      return { ok: true };
    });
    // In its retry wait: not due, though its run_at is 30 s in the past.
    expect(await claim()).toBeNull();
    const older = await normal(10_000);
    // A cancel makes the job due now so a worker can end it: due at once, and still ahead.
    await uow.transaction(async (r) => ({ ok: true, x: await r.jobs.makeDueNow(high) }));
    expect((await claim())?.lease.runId).toBe(high);
    expect((await claim())?.lease.runId).toBe(older);
  });

  it('REQ-265: the credit is bounded by the column check', async () => {
    await expect(enqueued(86_400_001)).rejects.toThrow();
  });
});
