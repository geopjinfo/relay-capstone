import type { Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type ApprovalReceipt,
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
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const HEX_C = 'c'.repeat(64);

/** A run parked on a pending gate, as the worker's pause checkpoint leaves it. */
async function parkedGate(): Promise<{ runId: string; approvalId: string }> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  const approvalId = `apr_r${String(++seq).padStart(5, '0')}`;
  await uow.transaction(async (r) => {
    const claimed = await r.jobs.claimNext('w1', 30_000);
    if (claimed?.lease.runId !== runId) throw new Error('claimed the wrong run');
    const lease: Lease = claimed.lease;
    await r.jobs.fence(lease);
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

const receipt = (
  runId: string,
  approvalId: string,
  decidedAt: Date,
  over: Partial<ApprovalReceipt> = {},
): ApprovalReceipt => ({
  runId,
  chainIndex: 1,
  approvalId,
  stepSeq: 1,
  decision: 'approved',
  decidedBy: 'usr_1',
  decidedVia: 'session',
  decidedAt,
  contextSha256: HEX_A,
  contextVerified: true,
  prevReceiptSha256: null,
  receiptSha256: HEX_B,
  ...over,
});

describe('approval receipt repository (REQ-383)', () => {
  it('REQ-383: the decision time pg reads back is stored and read again to the same millisecond', async () => {
    const { runId, approvalId } = await parkedGate();
    const decidedAt = await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(runId);
      const d = await r.approvals.decidePending(approvalId, 'approved', 'demo-approver');
      if (d.kind !== 'decided' || d.approval.decidedAt === null) throw new Error('not decided');
      expect(await r.approvalReceipts.tail(runId)).toBeNull();
      await r.approvalReceipts.append(receipt(runId, approvalId, d.approval.decidedAt));
      return { ok: true, at: d.approval.decidedAt };
    });
    const read = await uow.transaction(async (r) => ({
      ok: true,
      tail: await r.approvalReceipts.tail(runId),
      list: await r.approvalReceipts.listForRun(runId),
    }));
    expect(read.tail).toEqual({ chainIndex: 1, receiptSha256: HEX_B });
    expect(read.list).toHaveLength(1);
    expect(read.list[0]?.decidedAt.getTime()).toBe(decidedAt.at.getTime());
    expect(read.list[0]).toMatchObject({ nodeId: 'gate', approvalId, contextVerified: true });
  });

  it('REQ-383: a time finer than a millisecond, a first link with a back-link and a fork are refused', async () => {
    const { runId, approvalId } = await parkedGate();
    const insert = (values: string, prev = false) =>
      db.pool.query(
        `INSERT INTO approval_receipts (run_id, chain_index, approval_id, workspace_id, step_seq,
           decision, decided_by, decided_at, context_sha256, context_verified,
           prev_receipt_sha256, receipt_sha256)
         VALUES ${values}`,
        prev ? [runId, approvalId, HEX_A, HEX_B, HEX_C] : [runId, approvalId, HEX_A, HEX_B],
      );
    await expect(
      insert(`($1, 1, $2, 'ws_default', 1, 'approved', 'u', '2026-12-08T00:00:00.123456Z',
               $3, false, NULL, $4)`),
    ).rejects.toThrow(/approval_receipts_decided_at_check/);
    await expect(
      insert(
        `($1, 1, $2, 'ws_default', 1, 'approved', 'u', '2026-12-08T00:00:00.123Z',
               $3, false, $5, $4)`,
        true,
      ),
    ).rejects.toThrow(/approval_receipts_first_link/);
    await expect(
      insert(`($1, 2, $2, 'ws_default', 1, 'approved', 'u', '2026-12-08T00:00:00.123Z',
               $3, false, NULL, $4)`),
    ).rejects.toThrow(/approval_receipts_first_link/);
    await insert(`($1, 1, $2, 'ws_default', 1, 'approved', 'u', '2026-12-08T00:00:00.123Z',
                  $3, false, NULL, $4)`);
    // A second chain head for the same run: the primary key refuses the fork.
    await expect(
      db.pool.query(
        `INSERT INTO approval_receipts (run_id, chain_index, approval_id, workspace_id, step_seq,
           decision, decided_by, decided_at, context_sha256, context_verified, receipt_sha256)
         SELECT run_id, 1, 'apr_fork', workspace_id, 1, 'approved', 'u', decided_at,
                context_sha256, false, receipt_sha256 FROM approval_receipts WHERE run_id = $1`,
        [runId],
      ),
    ).rejects.toThrow(/approval_receipts_pkey|violates foreign key/);
  });

  it("REQ-383: a receipt can't name a run of another workspace and goes when its run is purged", async () => {
    const { runId, approvalId } = await parkedGate();
    await expect(
      db.pool.query(
        `INSERT INTO approval_receipts (run_id, chain_index, approval_id, workspace_id, step_seq,
           decision, decided_by, decided_at, context_sha256, context_verified, receipt_sha256)
         VALUES ($1, 1, $2, 'ws_nope', 1, 'approved', 'u', now()::timestamptz(3), $3, false, $3)`,
        [runId, approvalId, HEX_A],
      ),
    ).rejects.toThrow(/foreign key/);
    await uow.transaction(async (r) => {
      await r.approvalReceipts.append(
        receipt(runId, approvalId, new Date('2026-12-08T01:02:03.004Z')),
      );
      return { ok: true };
    });
    await db.pool.query('DELETE FROM runs WHERE id = $1', [runId]);
    const left = await db.pool.query('SELECT 1 FROM approval_receipts WHERE run_id = $1', [runId]);
    expect(left.rowCount).toBe(0);
  });
});
