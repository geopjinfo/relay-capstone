import { LeaseLostError, type Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Decider,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  insertQueuedRun,
  insertWorkflow,
  readJob,
  readRun,
  waitUntilLeaseExpired,
} from '../../../../../test/harness/builders.js';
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

const apr = (): string => `apr_${String(++seq).padStart(6, '0')}`;

async function claim(runId: string, leaseMs = 30_000): Promise<Lease> {
  const c = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w1', leaseMs),
  }));
  if (c.c?.lease.runId !== runId) throw new Error('claimed the wrong run');
  return c.c.lease;
}

async function claimedRun(leaseMs?: number): Promise<Lease> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  return claim(await insertQueuedRun(db.pool, { workflowId: wf }), leaseMs);
}

/** The approval pause, shaped like the step service's checkpoint (SAD 9d). */
function pause(lease: Lease, stepSeq: number, approvalId = apr()) {
  return uow.transaction(async (r) => {
    await r.jobs.fence(lease);
    await r.steps.write(lease, {
      stepSeq,
      nodeId: 'gate',
      nodeType: 'approval',
      status: 'waiting',
      attempt: 1,
    });
    await r.approvals.insertPending(lease, {
      id: approvalId,
      nodeId: 'gate',
      stepSeq,
      message: 'Refund $250?',
    });
    await r.runs.advance(lease, { countStep: true, status: 'waiting_approval' });
    await r.jobs.park(lease);
    return { ok: true, approvalId };
  });
}

/** The api's decision transaction, in the documented lock order (CODING_STANDARDS §9). */
function decide(
  approvalId: string,
  decision: 'approved' | 'rejected',
  by: string | Decider = 'demo-approver',
) {
  return uow.transaction(async (r) => {
    const runId = await r.approvals.findRunId(approvalId);
    if (runId === null) return { ok: false, error: 'not_found' as const };
    const job = await r.jobs.lockForUpdate(runId);
    if (job?.state !== 'parked') return { ok: false, error: 'already_decided' as const };
    const decided = await r.approvals.decidePending(approvalId, decision, by);
    if (decided.kind === 'not_pending') return { ok: false, error: 'already_decided' as const };
    if (decision === 'approved' && !(await r.jobs.markReady(runId))) {
      return { ok: false, error: 'not_parked' as const };
    }
    return { ok: true, approval: decided.approval };
  });
}

describe('approval repository', () => {
  it('REQ-056: one checkpoint writes the pending approval and waiting step, sets waiting_approval and parks the job', async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    expect(await readRun(db.pool, lease.runId)).toMatchObject({ status: 'waiting_approval' });
    expect(await readJob(db.pool, lease.runId)).toMatchObject({
      state: 'parked',
      leaseOwner: null,
      leaseLive: false,
    });
    const got = await uow.transaction(async (r) => ({
      ok: true,
      a: await r.approvals.get(approvalId),
    }));
    expect(got.a).toMatchObject({
      id: approvalId,
      runId: lease.runId,
      nodeId: 'gate',
      stepSeq: 1,
      message: 'Refund $250?',
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
    });
    // A parked job is never claimed, and its lease can't be renewed.
    const next = await uow.transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext('w2', 30_000),
    }));
    expect(next.c).toBeNull();
    await expect(
      uow.transaction(async (r) => {
        await r.jobs.heartbeat(lease);
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it('REQ-056: a worker whose lease was reclaimed inserts no approval', async () => {
    const stale = await claimedRun(300);
    await waitUntilLeaseExpired(db.pool, stale.runId);
    const fresh = await claim(stale.runId);
    const id = apr();
    // The new owner's step row exists; the stale holder skips the fence, as a buggy caller would,
    // so only the insert's own guard stands in the way.
    await expect(
      uow.transaction(async (r) => {
        await r.steps.write(fresh, {
          stepSeq: 1,
          nodeId: 'gate',
          nodeType: 'approval',
          status: 'waiting',
          attempt: 1,
        });
        await r.approvals.insertPending(stale, { id, nodeId: 'gate', stepSeq: 1, message: 'm' });
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const { rows } = await db.pool.query('SELECT 1 FROM approvals WHERE id = $1', [id]);
    expect(rows).toHaveLength(0);
  });

  it('REQ-016: approve records the decider and time, requeues the job, and a second click finds nothing pending', async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const before = await readJob(db.pool, lease.runId);
    const first = await decide(approvalId, 'approved');
    expect(first).toMatchObject({
      ok: true,
      approval: { status: 'approved', decidedBy: 'demo-approver' },
    });
    if (!first.ok) throw new Error('expected a decision');
    expect(first.approval.decidedAt).toBeInstanceOf(Date);
    // Requeued: ready, due now, and the version moves so no older claim can write.
    expect(await readJob(db.pool, lease.runId)).toMatchObject({
      state: 'ready',
      leaseVersion: before.leaseVersion + 1,
    });
    expect(await decide(approvalId, 'rejected')).toEqual({ ok: false, error: 'already_decided' });
    // The run stays waiting_approval until a worker claims it (SAD 9d).
    expect(await readRun(db.pool, lease.runId)).toMatchObject({ status: 'waiting_approval' });
    await claim(lease.runId);
    expect(await readRun(db.pool, lease.runId)).toMatchObject({ status: 'running' });
  });

  it('REQ-056: deciding a row that is no longer pending matches 0 rows and says whether the id exists', async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const r = await uow.transaction(async (repos) => {
      const once = await repos.approvals.decidePending(approvalId, 'rejected', 'a');
      const twice = await repos.approvals.decidePending(approvalId, 'approved', 'b');
      const unknown = await repos.approvals.decidePending('apr_missing', 'approved', 'b');
      return { ok: false, once: once.kind, twice, unknown };
    });
    expect(r).toMatchObject({
      once: 'decided',
      twice: { kind: 'not_pending', exists: true },
      unknown: { kind: 'not_pending', exists: false },
    });
  });

  it('REQ-056: concurrent approve and reject queue on the job row and exactly one decides', async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const results = await Promise.all([
      decide(approvalId, 'approved'),
      decide(approvalId, 'rejected'),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.filter((x) => !x.ok)).toEqual([{ ok: false, error: 'already_decided' }]);
    const { rows } = await db.pool.query<{ status: string }>(
      'SELECT status FROM approvals WHERE id = $1',
      [approvalId],
    );
    expect(['approved', 'rejected']).toContain(rows[0]?.status);
  });

  it('REQ-043: cancel closes the pending approval, and a decision on it then finds nothing pending', async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const closed = await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(lease.runId);
      return { ok: true, n: await r.approvals.closePending(lease.runId) };
    });
    expect(closed.n).toBe(1);
    const after = await uow.transaction(async (r) => ({
      ok: true,
      a: await r.approvals.get(approvalId),
      again: await r.approvals.decidePending(approvalId, 'approved', 'x'),
    }));
    expect(after.a).toMatchObject({ status: 'closed', decidedBy: null, decidedAt: null });
    expect(after.again).toEqual({ kind: 'not_pending', exists: true });
  });

  it('REQ-056: markReady touches only a parked job, never a leased one', async () => {
    const lease = await claimedRun();
    const before = await readJob(db.pool, lease.runId);
    const res = await uow.transaction(async (r) => ({
      ok: true,
      moved: await r.jobs.markReady(lease.runId),
    }));
    expect(res.moved).toBe(false);
    expect(await readJob(db.pool, lease.runId)).toEqual(before);
  });

  it('REQ-017: the gate reads only the most recent approval before the sensitive step', async () => {
    const lease = await claimedRun();
    const first = await pause(lease, 1);
    await decide(first.approvalId, 'approved');
    const again = await claim(lease.runId);
    // Loop iteration 2 passes the gate again at step 3; that newer gate is still pending.
    await uow.transaction(async (r) => {
      await r.jobs.fence(again);
      await r.steps.write(again, {
        stepSeq: 1,
        nodeId: 'gate',
        nodeType: 'approval',
        status: 'succeeded',
        attempt: 1,
      });
      await r.steps.write(again, {
        stepSeq: 2,
        nodeId: 'refund',
        nodeType: 'order_action',
        status: 'succeeded',
        attempt: 1,
      });
      return { ok: true };
    });
    const second = await pause(again, 3);
    const gates = await uow.transaction(async (r) => ({
      ok: true,
      atTwo: await r.approvals.latestGateBefore(lease.runId, 2),
      atFour: await r.approvals.latestGateBefore(lease.runId, 4),
      atOne: await r.approvals.latestGateBefore(lease.runId, 1),
    }));
    expect(gates.atTwo).toEqual({
      id: first.approvalId,
      runId: lease.runId,
      nodeId: 'gate',
      stepSeq: 1,
      status: 'approved',
    });
    expect(gates.atFour).toMatchObject({ id: second.approvalId, stepSeq: 3, status: 'pending' });
    expect(gates.atOne).toBeNull();
  });
  it("REQ-499: a guarded ai step's approval is never a gate, and atStep reads it by its own step (D-1197)", async () => {
    const lease = await claimedRun();
    const gate = await pause(lease, 1);
    await decide(gate.approvalId, 'approved');
    const again = await claim(lease.runId);
    const guardId = apr();
    await uow.transaction(async (r) => {
      await r.jobs.fence(again);
      await r.steps.write(again, {
        stepSeq: 1,
        nodeId: 'gate',
        nodeType: 'approval',
        status: 'succeeded',
        attempt: 1,
      });
      await r.steps.write(again, {
        stepSeq: 2,
        nodeId: 'classify',
        nodeType: 'ai',
        status: 'waiting',
        attempt: 1,
      });
      await r.approvals.insertPending(again, {
        id: guardId,
        nodeId: 'classify',
        stepSeq: 2,
        message: 'The input guard matched secret_request',
      });
      await r.runs.advance(again, { countStep: true, status: 'waiting_approval' });
      await r.jobs.park(again);
      return { ok: true };
    });
    await decide(guardId, 'approved');
    const reads = await uow.transaction(async (r) => ({
      ok: true,
      gate: await r.approvals.latestGateBefore(lease.runId, 3),
      guard: await r.approvals.atStep(lease.runId, 2),
      none: await r.approvals.atStep(lease.runId, 3),
    }));
    // The newer approved row is the guard's; the gate a sensitive step may use is still step 1's.
    expect(reads.gate).toMatchObject({ id: gate.approvalId, stepSeq: 1, nodeId: 'gate' });
    expect(reads.guard).toEqual({
      id: guardId,
      runId: lease.runId,
      nodeId: 'classify',
      stepSeq: 2,
      status: 'approved',
    });
    expect(reads.none).toBeNull();
  });

  it('REQ-017: the latest sensitive step before a seq tells the gate its approval was already used', async () => {
    const lease = await claimedRun();
    const first = await pause(lease, 1);
    await decide(first.approvalId, 'approved');
    const again = await claim(lease.runId);
    await uow.transaction(async (r) => {
      await r.jobs.fence(again);
      await r.steps.write(again, {
        stepSeq: 1,
        nodeId: 'gate',
        nodeType: 'approval',
        status: 'succeeded',
        attempt: 1,
      });
      await r.steps.write(again, {
        stepSeq: 2,
        nodeId: 'refund',
        nodeType: 'order_action',
        status: 'succeeded',
        attempt: 1,
      });
      await r.steps.write(again, {
        stepSeq: 3,
        nodeId: 'note',
        nodeType: 'notify',
        status: 'succeeded',
        attempt: 1,
      });
      return { ok: true };
    });
    const read = (before: number, types: readonly string[]) =>
      uow
        .transaction(async (r) => ({
          ok: true,
          v: await r.steps.latestSensitiveStepBefore(lease.runId, before, types),
        }))
        .then((x) => x.v);
    // A loop back to the refund at step 4: the gate at 1 was already spent by the refund at 2.
    expect(await read(4, ['order_action'])).toBe(2);
    expect(await read(2, ['order_action'])).toBeNull();
    expect(await read(4, [])).toBeNull();
  });

  it('REQ-016: the api list joins the workflow id, filters by status, pending oldest first', async () => {
    const first = await pause(await claimedRun(), 1);
    const second = await pause(await claimedRun(), 1);
    const list = await uow.transaction(async (r) => ({
      ok: true,
      v: await r.approvals.list('pending'),
    }));
    const ids = list.v.map((a) => a.id);
    expect(ids.indexOf(first.approvalId)).toBeLessThan(ids.indexOf(second.approvalId));
    expect(list.v.every((a) => a.status === 'pending' && a.workflowId === wf)).toBe(true);
    const closed = await uow.transaction(async (r) => ({
      ok: true,
      v: await r.approvals.list('closed'),
    }));
    expect(closed.v.some((a) => a.id === first.approvalId)).toBe(false);
  });

  it('REQ-020: the unleased cancel closes waits but never a dispatching row (SAD 9h)', async () => {
    const lease = await claimedRun();
    await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      await r.steps.write(lease, {
        stepSeq: 1,
        nodeId: 'send',
        nodeType: 'notify',
        status: 'dispatching',
        attempt: 1,
        idempotencyKey: `${lease.runId}:1`,
      });
      await r.runs.advance(lease, { countStep: true });
      await r.jobs.release(lease, 0);
      return { ok: true };
    });
    const res = await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(lease.runId);
      return {
        ok: true,
        closed: await r.steps.cancelUnleasedWaits(lease.runId, { code: 'cancelled', message: 'x' }),
      };
    });
    expect(res.closed).toBe(0);
    const { rows } = await db.pool.query<{ status: string }>(
      'SELECT status FROM steps WHERE run_id = $1',
      [lease.runId],
    );
    expect(rows).toEqual([{ status: 'dispatching' }]);
  });

  it('REQ-016: cancelUnleased ends a live run once and refuses a terminal one', async () => {
    const lease = await claimedRun();
    await pause(lease, 1);
    const end = () =>
      uow.transaction(async (r) => ({
        ok: true,
        v: await r.runs.cancelUnleased(lease.runId, { code: 'approval_rejected', message: 'no' }),
      }));
    expect((await end()).v).toBe(true);
    expect(await readRun(db.pool, lease.runId)).toMatchObject({ status: 'cancelled' });
    expect((await end()).v).toBe(false);
  });

  it('REQ-020: hasOpenDispatching and makeDueNow see only what the cancel flag path needs', async () => {
    const lease = await claimedRun();
    const read = <T>(fn: (r: Repositories) => Promise<T>) =>
      uow.transaction(async (r) => ({ ok: true, v: await fn(r) })).then((x) => x.v);
    expect(await read((r) => r.steps.hasOpenDispatching(lease.runId))).toBe(false);
    // Leased: not ready, so it can't be made due.
    expect(await read((r) => r.jobs.makeDueNow(lease.runId))).toBe(false);
    await pause(lease, 1);
    // Parked, with a waiting row: neither applies.
    expect(await read((r) => r.steps.hasOpenDispatching(lease.runId))).toBe(false);
    expect(await read((r) => r.jobs.makeDueNow(lease.runId))).toBe(false);
  });

  it('REQ-209: countPending counts pending approvals only', async () => {
    const count = async (): Promise<number> =>
      (await uow.transaction(async (r) => ({ ok: true, n: await r.approvals.countPending() }))).n;
    const before = await count();
    const first = await claimedRun();
    await pause(first, 1);
    // claimedRun retires every other job, so only the second run stays parked for a decision.
    const second = await pause(await claimedRun(), 1);
    expect(await count()).toBe(before + 2);
    expect((await decide(second.approvalId, 'rejected')).ok).toBe(true);
    expect(await count()).toBe(before + 1);
    await uow.transaction(async (r) => ({
      ok: true,
      n: await r.approvals.closePending(first.runId),
    }));
    expect(await count()).toBe(before);
  });

  it('REQ-214: a decision stores its identity; only a decided row may carry one', async () => {
    const user = `usr_${String(++seq)}`;
    await db.pool.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      user,
      `${user}@example.com`,
    ]);
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const res = await decide(approvalId, 'approved', {
      by: user,
      via: 'session',
      userId: user,
      role: 'approver',
      comment: 'ok',
    });
    expect(res).toMatchObject({
      ok: true,
      approval: {
        decidedBy: user,
        decidedVia: 'session',
        decidedByUserId: user,
        decidedRole: 'approver',
        comment: 'ok',
      },
    });
    // A pending row can't carry a decider, and only a person has a role or a user id.
    await expect(
      db.pool.query(
        `UPDATE approvals SET comment = 'x', status = 'pending', decided_by = NULL,
        decided_at = NULL WHERE id = $1`,
        [approvalId],
      ),
    ).rejects.toMatchObject({ constraint: 'approvals_decision_identity_check' });
    for (const via of ["'api_key'", "'demo_token'", 'NULL']) {
      await expect(
        db.pool.query(`UPDATE approvals SET decided_via = ${via} WHERE id = $1`, [approvalId]),
      ).rejects.toMatchObject({ constraint: 'approvals_decision_identity_check' });
    }
    // Deleting the user keeps the decision and the id string that names them, and the run they
    // started loses only the link.
    await db.pool.query('UPDATE runs SET triggered_by_user_id = $1 WHERE id = $2', [
      user,
      lease.runId,
    ]);
    await db.pool.query('DELETE FROM users WHERE id = $1', [user]);
    const run = await db.pool.query<{ triggered_by_user_id: string | null }>(
      'SELECT triggered_by_user_id FROM runs WHERE id = $1',
      [lease.runId],
    );
    expect(run.rows[0]?.triggered_by_user_id).toBeNull();
    const kept = await db.pool.query<{ decided_by: string; decided_by_user_id: string | null }>(
      'SELECT decided_by, decided_by_user_id FROM approvals WHERE id = $1',
      [approvalId],
    );
    expect(kept.rows[0]).toEqual({ decided_by: user, decided_by_user_id: null });
  });

  it('REQ-461: a Slack decision is recorded as a person, with the user id and role', async () => {
    const user = `usr_${String(++seq)}`;
    await db.pool.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      user,
      `${user}@example.com`,
    ]);
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const res = await decide(approvalId, 'rejected', {
      by: user,
      via: 'slack',
      userId: user,
      role: 'approver',
      comment: 'Wrong amount',
    });
    expect(res).toMatchObject({
      ok: true,
      approval: {
        status: 'rejected',
        decidedBy: user,
        decidedVia: 'slack',
        decidedByUserId: user,
        decidedRole: 'approver',
        comment: 'Wrong amount',
      },
    });
    // Only these ways exist; a person's id and role still need a person's way in.
    await expect(
      db.pool.query(`UPDATE approvals SET decided_via = 'email' WHERE id = $1`, [approvalId]),
    ).rejects.toMatchObject({ constraint: 'approvals_decided_via_check' });
    await expect(
      db.pool.query(`UPDATE approvals SET decided_via = 'api_key' WHERE id = $1`, [approvalId]),
    ).rejects.toMatchObject({ constraint: 'approvals_decision_identity_check' });
    // A Slack decision always carries the person's role.
    await expect(
      db.pool.query(`UPDATE approvals SET decided_role = NULL WHERE id = $1`, [approvalId]),
    ).rejects.toMatchObject({ constraint: 'approvals_decision_identity_check' });
  });

  it('REQ-462: a Teams decision is recorded as a person, with the user id and role', async () => {
    const user = `usr_${String(++seq)}`;
    await db.pool.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
      user,
      `${user}@example.com`,
    ]);
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const res = await decide(approvalId, 'approved', {
      by: user,
      via: 'teams',
      userId: user,
      role: 'approver',
    });
    expect(res).toMatchObject({
      ok: true,
      approval: { decidedVia: 'teams', decidedByUserId: user, decidedRole: 'approver' },
    });
    // A Teams decision always carries the person's role.
    await expect(
      db.pool.query(`UPDATE approvals SET decided_role = NULL WHERE id = $1`, [approvalId]),
    ).rejects.toMatchObject({ constraint: 'approvals_decision_identity_check' });
  });

  it("REQ-461: pendingAt finds the run's pending gate at a node, and nothing once decided", async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const read = (runId: string, nodeId: string) =>
      uow.transaction(async (r) => ({ ok: true, id: await r.approvals.pendingAt(runId, nodeId) }));
    expect((await read(lease.runId, 'gate')).id).toBe(approvalId);
    expect((await read(lease.runId, 'other')).id).toBeNull();
    expect((await read('run_missing', 'gate')).id).toBeNull();
    await decide(approvalId, 'approved');
    expect((await read(lease.runId, 'gate')).id).toBeNull();
  });

  it("REQ-464: pendingGateAt names the pending gate's step and opening, and nothing once decided", async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const read = (runId: string, nodeId: string) =>
      uow.transaction(async (r) => ({
        ok: true,
        step: await r.approvals.pendingGateAt(runId, nodeId),
      }));
    const open = (await read(lease.runId, 'gate')).step;
    expect(open?.stepSeq).toBe(1);
    expect(Math.abs((open?.openedAt.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    expect((await read(lease.runId, 'other')).step).toBeNull();
    await decide(approvalId, 'approved');
    expect((await read(lease.runId, 'gate')).step).toBeNull();
  });

  it('REQ-214: a plain string decider is recorded as the demo token, with no identity', async () => {
    const lease = await claimedRun();
    const { approvalId } = await pause(lease, 1);
    const res = await decide(approvalId, 'approved', 'demo-approver');
    expect(res).toMatchObject({
      ok: true,
      approval: {
        decidedBy: 'demo-approver',
        decidedVia: 'demo_token',
        decidedByUserId: null,
        decidedRole: null,
        comment: null,
      },
    });
  });
});
