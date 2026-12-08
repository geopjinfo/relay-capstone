import type {
  Approval,
  ApprovalPage,
  ApprovalReceiptChain,
  ApprovalStatus,
  DecisionResponse,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  ApprovalReceiptService,
  ReceiptChainView,
} from '../services/approval-receipt-service.js';
import type {
  ApprovalPageRequest,
  ApprovalService,
  Decision,
  DecisionInput,
} from '../services/approval-service.js';
import { toApproval as plainApproval, toApprovalWithContext } from './approval-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface ApprovalController {
  list(status: ApprovalStatus | undefined): Res<Approval[]>;
  listPage(req: ApprovalPageRequest): Res<ApprovalPage>;
  get(id: string): Res<Approval>;
  decide(
    id: string,
    decision: Decision,
    input: DecisionInput,
    log: Logger,
    source: AuditSource,
  ): Res<DecisionResponse>;
  /** A run's approval receipt chain (REQ-383); only wired with the flag. */
  receipts(runId: string): Res<ApprovalReceiptChain>;
}

export function createApprovalController(
  service: ApprovalService,
  /** RELAY_APPROVAL_RECEIPTS (REQ-383): answers carry context_sha256 and the chain route reads. */
  receiptService?: ApprovalReceiptService,
): ApprovalController {
  const toApproval = receiptService === undefined ? plainApproval : toApprovalWithContext;
  return {
    async list(status) {
      const res = await service.list(status);
      return res.ok
        ? { status: SUCCESS_STATUS.listApprovals, body: res.value.map(toApproval) }
        : toErrorResult(res.error);
    },
    async listPage(req) {
      const res = await service.listPage(req);
      return res.ok
        ? {
            status: SUCCESS_STATUS.listApprovals,
            body: {
              approvals: res.value.approvals.map(toApproval),
              next_cursor: res.value.nextCursor,
            },
          }
        : toErrorResult(res.error);
    },
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? { status: SUCCESS_STATUS.getApproval, body: toApproval(res.value) }
        : toErrorResult(res.error);
    },
    async decide(id, decision, input, log, source) {
      const res = await service.decide(id, decision, input, log, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.decideApproval,
            body: { ...toApproval(res.value.approval), run_status: res.value.runStatus },
          }
        : toErrorResult(res.error);
    },
    async receipts(runId) {
      if (receiptService === undefined)
        return toErrorResult({ code: 'not_found', message: 'Not found' });
      const res = await receiptService.chain(runId);
      return res.ok
        ? { status: SUCCESS_STATUS.getApprovalReceipts, body: toChain(res.value) }
        : toErrorResult(res.error);
    },
  };
}

function toChain(v: ReceiptChainView): ApprovalReceiptChain {
  return {
    receipts: v.receipts.map((r) => ({
      chain_index: r.chainIndex,
      approval_id: r.approvalId,
      node_id: r.nodeId,
      step_seq: r.stepSeq,
      decision: r.decision,
      decided_by: r.decidedBy,
      decided_via: r.decidedVia,
      decided_at: r.decidedAt.toISOString(),
      context_sha256: r.contextSha256,
      context_verified: r.contextVerified,
      prev_receipt_sha256: r.prevReceiptSha256,
      receipt_sha256: r.receiptSha256,
    })),
    chain_consistent: v.consistent,
    broken_at: v.brokenAt,
  };
}
