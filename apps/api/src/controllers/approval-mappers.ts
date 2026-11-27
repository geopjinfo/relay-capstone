import type { Approval } from '@relay/contract';
import type { ApprovalView } from '../services/approval-service.js';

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
  };
}
