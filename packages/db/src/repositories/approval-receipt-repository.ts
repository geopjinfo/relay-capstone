import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** One decision's receipt (REQ-383): a link in its run's hash chain. */
export interface ApprovalReceipt {
  readonly runId: string;
  readonly chainIndex: number;
  readonly approvalId: string;
  readonly stepSeq: number;
  readonly decision: 'approved' | 'rejected';
  readonly decidedBy: string;
  readonly decidedVia: string | null;
  /** Millisecond precision: the value the hash covers, never `approvals.decided_at`. */
  readonly decidedAt: Date;
  readonly contextSha256: string;
  readonly contextVerified: boolean;
  readonly prevReceiptSha256: string | null;
  readonly receiptSha256: string;
}

/** A receipt as the run's provenance lists it, with the gate's node. */
export interface ListedApprovalReceipt extends ApprovalReceipt {
  readonly nodeId: string;
}

export interface ApprovalReceiptTail {
  readonly chainIndex: number;
  readonly receiptSha256: string;
}

export interface ApprovalReceiptRepository {
  /** The run's newest receipt; the caller holds the run's job lock, so it can't move. */
  tail(runId: string): Promise<ApprovalReceiptTail | null>;
  append(receipt: ApprovalReceipt): Promise<void>;
  /** Oldest first. */
  listForRun(runId: string): Promise<readonly ListedApprovalReceipt[]>;
}

export function createApprovalReceiptRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): ApprovalReceiptRepository {
  const ws = scope.workspaceId;
  return {
    async tail(runId) {
      const row = await db
        .selectFrom('approval_receipts')
        .select(['chain_index', 'receipt_sha256'])
        .where('workspace_id', '=', ws)
        .where('run_id', '=', runId)
        .orderBy('chain_index', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined
        ? null
        : { chainIndex: row.chain_index, receiptSha256: row.receipt_sha256 };
    },

    async append(r) {
      await db
        .insertInto('approval_receipts')
        .values({
          run_id: r.runId,
          chain_index: r.chainIndex,
          approval_id: r.approvalId,
          workspace_id: ws,
          step_seq: r.stepSeq,
          decision: r.decision,
          decided_by: r.decidedBy,
          decided_via: r.decidedVia,
          // The same Date the hash was built from, so the stored time verifies (D-1762).
          decided_at: r.decidedAt,
          context_sha256: r.contextSha256,
          context_verified: r.contextVerified,
          prev_receipt_sha256: r.prevReceiptSha256,
          receipt_sha256: r.receiptSha256,
        })
        .execute();
    },

    async listForRun(runId) {
      const rows = await db
        .selectFrom('approval_receipts as r')
        .innerJoin('approvals as a', 'a.id', 'r.approval_id')
        .select([
          'r.run_id',
          'r.chain_index',
          'r.approval_id',
          'r.step_seq',
          'r.decision',
          'r.decided_by',
          'r.decided_via',
          'r.decided_at',
          'r.context_sha256',
          'r.context_verified',
          'r.prev_receipt_sha256',
          'r.receipt_sha256',
          'a.node_id',
        ])
        .where('r.workspace_id', '=', ws)
        .where('r.run_id', '=', runId)
        .orderBy('r.chain_index', 'asc')
        .execute();
      return rows.map((row) => ({
        runId: row.run_id,
        chainIndex: row.chain_index,
        approvalId: row.approval_id,
        stepSeq: row.step_seq,
        decision: row.decision,
        decidedBy: row.decided_by,
        decidedVia: row.decided_via,
        decidedAt: row.decided_at,
        contextSha256: row.context_sha256,
        contextVerified: row.context_verified,
        prevReceiptSha256: row.prev_receipt_sha256,
        receiptSha256: row.receipt_sha256,
        nodeId: row.node_id,
      }));
    },
  };
}
