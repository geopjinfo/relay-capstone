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

/** The park checkpoint, shaped like the step service's (REQ-284; REQ-285 with `child`). */
function park(
  lease: Lease,
  opts: {
    id?: string;
    key?: string;
    timeoutMs?: number;
    child?: { workflowId: string; input: object };
  } = {},
) {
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
      ...(opts.child === undefined ? {} : { child: opts.child }),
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

  it('REQ-285: a call_workflow park writes a child_run waitpoint with its request, which no event delivery or completion by id can settle', async () => {
    const lease = await claimedRun();
    const child = { workflowId: 'wf_child', input: { a: 1 } };
    const { id } = await park(lease, { key: 'wf_child', child });
    const row = await db.pool.query<{ kind: string; request: unknown }>(
      'SELECT kind, request FROM waitpoints WHERE id = $1',
      [id],
    );
    expect(row.rows).toEqual([
      { kind: 'child_run', request: { workflow_id: 'wf_child', input: { a: 1 } } },
    ]);
    const delivered = await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(lease.runId);
      return {
        ok: true,
        ids: await r.waitpoints.pendingRunIds('relay:child_run', 'wf_child', 10),
        received: await r.waitpoints.receiveForRun(lease.runId, 'relay:child_run', 'wf_child', {}),
      };
    });
    expect(delivered.ids).toEqual([]);
    expect(delivered.received).toBeNull();
    expect((await complete(id, { status: 'succeeded' })).outcome).toEqual({
      kind: 'not_pending',
      exists: true,
    });
    // Only the child's end, keyed by the parent step, settles it, and only once.
    const result = { run_id: 'run_c', status: 'succeeded', output: {}, error: null };
    const told = () =>
      uow.transaction(async (r) => {
        await r.jobs.lockForUpdate(lease.runId);
        return { ok: true, w: await r.waitpoints.receiveChildResult(lease.runId, 1, result) };
      });
    expect((await told()).w).toMatchObject({ id, kind: 'child_run', status: 'received' });
    expect((await told()).w).toBeNull();
  });

  it('REQ-285: an event waitpoint never takes a child result, and a child_run row needs its request', async () => {
    const lease = await claimedRun();
    await park(lease);
    const told = await uow.transaction(async (r) => ({
      ok: true,
      w: await r.waitpoints.receiveChildResult(lease.runId, 1, { status: 'succeeded' }),
    }));
    expect(told.w).toBeNull();
    await expect(
      db.pool.query(`UPDATE waitpoints SET kind = 'child_run' WHERE run_id = $1`, [lease.runId]),
    ).rejects.toThrow(/waitpoints_request_check/);
  });

  it('REQ-285: a child run names its parent step once, only a call_workflow run has a parent, and nobody changes it later', async () => {
    const parent = await insertQueuedRun(db.pool, { workflowId: wf });
    const insert = (
      trigger: string,
      parentRunId: string | null,
      stepSeq: number | null,
      depth: number,
    ) =>
      db.pool.query(
        `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input,
           parent_run_id, parent_step_seq, call_depth)
         SELECT $1, w.id, w.definition, 'queued', $3, '{}', $4, $5, $6 FROM workflows w WHERE w.id = $2`,
        [`run_c${String(++seq)}`, wf, trigger, parentRunId, stepSeq, depth],
      );
    await insert('call_workflow', parent, 1, 1);
    await expect(insert('call_workflow', parent, 1, 1)).rejects.toThrow(/runs_parent_step_key/);
    await expect(insert('call_workflow', null, null, 0)).rejects.toThrow(
      /runs_call_workflow_check/,
    );
    await expect(insert('manual', parent, 2, 1)).rejects.toThrow(/runs_call_workflow_check/);
    await expect(insert('call_workflow', parent, 2, 4)).rejects.toThrow(/call_depth/);
    await expect(insert('call_workflow', parent, 2, 0)).rejects.toThrow(/runs_parent_check/);
    // Fixed at insert: a worker that may update runs still can't repoint a child.
    const other = await insertQueuedRun(db.pool, { workflowId: wf });
    for (const change of [
      `parent_run_id = '${other}'`,
      'parent_step_seq = 9',
      'call_depth = 2',
      `trigger_type = 'manual', parent_run_id = NULL, parent_step_seq = NULL, call_depth = 0`,
    ]) {
      await expect(
        db.pool.query(`UPDATE runs SET ${change} WHERE parent_run_id = $1`, [parent]),
        change,
      ).rejects.toThrow(/parent is fixed/);
    }
    await expect(
      db.pool.query(`UPDATE runs SET trigger_type = 'call_workflow' WHERE id = $1`, [other]),
    ).rejects.toThrow(/parent is fixed/);
    await db.pool.query(`UPDATE runs SET status = 'running' WHERE parent_run_id = $1`, [parent]);
  });
});
