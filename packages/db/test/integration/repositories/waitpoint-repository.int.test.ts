import { LeaseLostError, type Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 6,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const wpt = (): string => `wpt_${String(++seq).padStart(6, '0')}`;

async function claimedRun(): Promise<Lease> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  const c = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w1', 30_000),
  }));
  if (c.c?.lease.runId !== runId) throw new Error('claimed the wrong run');
  return c.c.lease;
}

/** The park checkpoint, shaped like the step service's (REQ-284). */
function park(lease: Lease, opts: { id?: string; key?: string; timeoutMs?: number } = {}) {
  const id = opts.id ?? wpt();
  return uow.transaction(async (r) => {
    await r.jobs.fence(lease);
    await r.steps.write(lease, {
      stepSeq: 1,
      nodeId: 'wait',
      nodeType: 'wait_event',
      status: 'waiting',
      attempt: 1,
    });
    await r.waitpoints.insertPending(lease, {
      id,
      nodeId: 'wait',
      stepSeq: 1,
      event: 'customer.reply',
      key: opts.key ?? 'ord_1',
      timeoutMs: opts.timeoutMs ?? 3_600_000,
    });
    await r.runs.advance(lease, { countStep: true });
    await r.jobs.release(lease, opts.timeoutMs ?? 3_600_000);
    return { ok: true, id };
  });
}

const stale = (lease: Lease): Lease => ({ ...lease, leaseVersion: lease.leaseVersion + 1 });

function complete(id: string, payload: unknown) {
  return uow.transaction(async (r) => {
    const runId = await r.waitpoints.findRunId(id);
    if (runId !== null) await r.jobs.lockForUpdate(runId);
    return { ok: true, outcome: await r.waitpoints.completeById(id, payload) };
  });
}

describe('waitpoint repository', () => {
  it('REQ-284: the park checkpoint writes a pending waitpoint in its run workspace, due with the job', async () => {
    const lease = await claimedRun();
    const { id } = await park(lease, { key: 'ord_a' });
    const row = await db.pool.query<{ status: string; workspace_id: string; same_due: boolean }>(
      `SELECT w.status, w.workspace_id, w.deadline_at = j.run_at AS same_due
         FROM waitpoints w JOIN jobs j ON j.run_id = w.run_id WHERE w.id = $1`,
      [id],
    );
    expect(row.rows).toEqual([{ status: 'pending', workspace_id: 'ws_default', same_due: true }]);
  });

  it('REQ-284: a stale lease opens and settles nothing', async () => {
    const lease = await claimedRun();
    await expect(
      uow.transaction(async (r) => {
        await r.waitpoints.insertPending(stale(lease), {
          id: wpt(),
          nodeId: 'wait',
          stepSeq: 1,
          event: 'customer.reply',
          key: 'k',
          timeoutMs: 1_000,
        });
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    await park(lease);
    await db.pool.query(
      `UPDATE waitpoints SET deadline_at = now() - interval '1 second' WHERE run_id = $1`,
      [lease.runId],
    );
    await expect(
      uow.transaction(async (r) => ({ ok: true, s: await r.waitpoints.settle(stale(lease), 1) })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const row = await db.pool.query(`SELECT status FROM waitpoints WHERE run_id = $1`, [
      lease.runId,
    ]);
    expect(row.rows).toEqual([{ status: 'pending' }]);
  });

  it('REQ-284: completion by id answers once; a second completion, an expired one and an unknown id do not', async () => {
    const lease = await claimedRun();
    const { id } = await park(lease);
    const first = await complete(id, { ok: 1 });
    expect(first.outcome).toMatchObject({
      kind: 'received',
      waitpoint: { id, payload: { ok: 1 } },
    });
    expect((await complete(id, { ok: 2 })).outcome).toEqual({ kind: 'not_pending', exists: true });
    expect((await complete('wpt_missing', {})).outcome).toEqual({
      kind: 'not_pending',
      exists: false,
    });

    const late = await claimedRun();
    const parked = await park(late);
    await db.pool.query(
      `UPDATE waitpoints SET deadline_at = now() - interval '1 second' WHERE id = $1`,
      [parked.id],
    );
    expect((await complete(parked.id, {})).outcome).toEqual({ kind: 'not_pending', exists: true });
  });

  it('REQ-284: delivery finds pending, unexpired waitpoints by event and key, only in its workspace', async () => {
    const a = await claimedRun();
    await park(a, { key: 'shared' });
    const b = await claimedRun();
    await park(b, { key: 'shared' });
    const expired = await claimedRun();
    await park(expired, { key: 'shared' });
    await db.pool.query(
      `UPDATE waitpoints SET deadline_at = now() - interval '1 second' WHERE run_id = $1`,
      [expired.runId],
    );
    const found = await uow.transaction(async (r) => ({
      ok: true,
      ids: await r.waitpoints.pendingRunIds('customer.reply', 'shared', 10),
      other: await r.waitpoints.pendingRunIds('customer.other', 'shared', 10),
      capped: await r.waitpoints.pendingRunIds('customer.reply', 'shared', 1),
    }));
    expect(found.ids).toEqual([a.runId, b.runId]);
    expect(found.other).toEqual([]);
    expect(found.capped).toEqual([a.runId]);

    const otherWs = createUnitOfWork(createDb(pool), (ex) =>
      createRepositories(ex, { workspaceId: 'ws_other' }),
    );
    const scoped = await otherWs.transaction(async (r) => ({
      ok: true,
      ids: await r.waitpoints.pendingRunIds('customer.reply', 'shared', 10),
      received: await r.waitpoints.receiveForRun(a.runId, 'customer.reply', 'shared', {}),
    }));
    expect(scoped).toEqual({ ok: true, ids: [], received: null });
  });

  it("REQ-284: the api's cancel closes a pending waitpoint, after which delivery finds nothing", async () => {
    const lease = await claimedRun();
    await park(lease, { key: 'cx' });
    const closed = await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(lease.runId);
      return { ok: true, n: await r.waitpoints.closePending(lease.runId) };
    });
    expect(closed.n).toBe(1);
    const after = await uow.transaction(async (r) => ({
      ok: true,
      w: await r.waitpoints.receiveForRun(lease.runId, 'customer.reply', 'cx', {}),
      list: await r.waitpoints.listForRun(lease.runId),
    }));
    expect(after.w).toBeNull();
    expect(after.list.map((w) => [w.status, w.settledAt !== null])).toEqual([['closed', true]]);
  });
});
