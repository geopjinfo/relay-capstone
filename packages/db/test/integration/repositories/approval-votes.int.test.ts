import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApprovalPolicyRepository,
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  type ApprovalPolicyRepository,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

type WithPolicies = Repositories & { readonly policies: ApprovalPolicyRepository };

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<WithPolicies>;
let wf: string;
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), (ex) => ({
    ...createRepositories(ex),
    policies: createApprovalPolicyRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }),
  }));
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A run paused at its gate, shaped like the step service's checkpoint (SAD 9d). */
async function pendingGate(): Promise<{ runId: string; approvalId: string }> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  seq += 1;
  const approvalId = `apr_votes_${String(seq)}`;
  await uow.transaction(async (r) => {
    const lease = (await r.jobs.claimNext('w1', 30_000))?.lease;
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    await r.steps.write(lease, {
      stepSeq: 1,
      nodeId: 'gate',
      nodeType: 'approval',
      status: 'waiting',
      attempt: 1,
    });
    await r.approvals.insertPending(lease, {
      id: approvalId,
      nodeId: 'gate',
      stepSeq: 1,
      message: 'Refund $250?',
    });
    await r.runs.advance(lease, { countStep: true, status: 'waiting_approval' });
    await r.jobs.park(lease);
    return { ok: true };
  });
  return { runId, approvalId };
}

const vote = (userId: string) => ({ userId, role: 'approver' as const, comment: null });

describe('approval votes', () => {
  it('REQ-287: a vote counts once per person', async () => {
    const { approvalId } = await pendingGate();
    const cast = (userId: string) =>
      uow.transaction(async (r) => ({
        ok: true,
        outcome: await r.policies.castVote(approvalId, vote(userId)),
      }));
    expect((await cast('usr_a')).outcome).toBe('counted');
    expect((await cast('usr_a')).outcome).toBe('repeat');
    expect((await cast('usr_b')).outcome).toBe('counted');
  });

  it('REQ-287: a vote on an approval deleted after the job lock reads as gone, not a database error', async () => {
    const { runId, approvalId } = await pendingGate();
    const res = await uow.transaction(async (r) => {
      // The vote path's order: the job lock, then a plain read of the gate (D-067).
      await r.jobs.lockForUpdate(runId);
      expect((await r.approvals.getListed(approvalId))?.status).toBe('pending');
      // Another connection removes the gate between the read and the insert, as a purge would.
      await db.pool.query('DELETE FROM approvals WHERE id = $1', [approvalId]);
      return { ok: false, outcome: await r.policies.castVote(approvalId, vote('usr_a')) };
    });
    expect(res.outcome).toBe('gone');
    const left = await db.pool.query('SELECT 1 FROM approval_votes WHERE approval_id = $1', [
      approvalId,
    ]);
    expect(left.rowCount).toBe(0);
  });

  it('REQ-287: a gate visited again in the same run gets a new approval, and its votes start from zero', async () => {
    const { runId, approvalId: first } = await pendingGate();
    const cast = (approvalId: string, userId: string) =>
      uow.transaction(async (r) => ({
        ok: true,
        outcome: await r.policies.castVote(approvalId, vote(userId)),
      }));
    expect((await cast(first, 'usr_a')).outcome).toBe('counted');
    // The loop comes back to the same node: the worker parks a new gate at a later step_seq.
    const second = `${first}_again`;
    // The first visit's gate step is done before the loop gets back to it.
    await db.pool.query(
      `UPDATE steps SET status = 'succeeded' WHERE run_id = $1 AND step_seq = 1`,
      [runId],
    );
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, attempt)
       VALUES ($1, 3, 'gate', 'approval', 'waiting', 1)`,
      [runId],
    );
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status)
       VALUES ($1, $2, 'gate', 3, 'Refund $250?', 'pending')`,
      [second, runId],
    );
    const votesOf = (approvalId: string) =>
      uow.transaction(async (r) => ({ ok: true, votes: await r.policies.listVotes(approvalId) }));
    expect((await votesOf(second)).votes).toEqual([]);
    expect((await cast(second, 'usr_a')).outcome).toBe('counted');
    expect((await votesOf(first)).votes).toHaveLength(1);
    expect((await votesOf(second)).votes).toHaveLength(1);
  });

  it('REQ-287: a foreign-key failure on anything but the approval is thrown, not read as gone', async () => {
    const { approvalId } = await pendingGate();
    const elsewhere = createUnitOfWork(createDb(pool), (ex) => ({
      ...createRepositories(ex),
      policies: createApprovalPolicyRepository(ex, { workspaceId: 'ws_missing' }),
    }));
    await expect(
      elsewhere.transaction(async (r) => ({
        ok: true,
        outcome: await r.policies.castVote(approvalId, vote('usr_a')),
      })),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
