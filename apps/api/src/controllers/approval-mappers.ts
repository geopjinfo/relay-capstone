import type { Approval } from '@relay/contract';
import type { ApprovalView } from '../services/approval-service.js';
import { approvalContextSha256 } from '../lib/approval-receipt.js';

const iso = (d: Date): string => d.toISOString();

export function toApproval(a: ApprovalView): Approval {
  return {
    id: a.id,
    run_id: a.runId,
    workflow_id: a.workflowId,
    node_id: a.nodeId,
    step_seq: a.stepSeq,
    message: a.message,
    status: a.status,
    decided_by: a.decidedBy,
    decided_at: a.decidedAt === null ? null : iso(a.decidedAt),
    created_at: iso(a.createdAt),
    ...identityOf(a),
  };
}

/** With RELAY_APPROVAL_RECEIPTS (REQ-383): the gate's context hash too; graded never has it. */
export function toApprovalWithContext(a: ApprovalView): Approval {
  return { ...toApproval(a), context_sha256: approvalContextSha256(a) };
}

/**
 * Who decided, for a person or a key, and any comment (REQ-214). A demo-token decision without
 * a comment, which is every decision under graded, adds nothing: the v1 shape byte for byte. A
 * production demo-token decision with a comment adds only `comment`.
 */
function identityOf(a: ApprovalView): Partial<Approval> {
  const comment = a.comment === null ? {} : { comment: a.comment };
  if (a.decidedVia === null || a.decidedVia === 'demo_token') return comment;
  return {
    decided_via: a.decidedVia,
    ...(a.decidedByUserId === null ? {} : { decided_by_user_id: a.decidedByUserId }),
    ...(a.decidedRole === null ? {} : { decided_role: a.decidedRole }),
    ...comment,
  };
}
