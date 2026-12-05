import type {
  ApprovalPolicy,
  ApprovalPolicyList,
  ApprovalVotes,
  ErrorBody,
  PutApprovalPolicyRequest,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  ApprovalPolicyService,
  ApprovalPolicyView,
} from '../services/approval-policy-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface ApprovalPolicyController {
  list(workflowId: string): Res<ApprovalPolicyList>;
  put(
    workflowId: string,
    nodeId: string,
    body: PutApprovalPolicyRequest,
    actor: string,
    source: AuditSource,
  ): Res<ApprovalPolicy>;
  votes(approvalId: string): Res<ApprovalVotes>;
}

const toWire = (p: ApprovalPolicyView): ApprovalPolicy => ({
  workflow_id: p.workflowId,
  node_id: p.nodeId,
  version: p.version,
  required_approvals: p.requiredApprovals,
  approver_user_ids: [...p.approverUserIds],
  created_by: p.createdBy,
  created_at: p.createdAt.toISOString(),
});

export function createApprovalPolicyController(
  service: ApprovalPolicyService,
): ApprovalPolicyController {
  return {
    async list(workflowId) {
      const res = await service.list(workflowId);
      return res.ok
        ? { status: SUCCESS_STATUS.listApprovalPolicies, body: { policies: res.value.map(toWire) } }
        : toErrorResult(res.error);
    },
    async put(workflowId, nodeId, body, actor, source) {
      const res = await service.put(
        workflowId,
        nodeId,
        body.version,
        { requiredApprovals: body.required_approvals, approverUserIds: body.approver_user_ids },
        actor,
        source,
      );
      return res.ok
        ? { status: SUCCESS_STATUS.putApprovalPolicy, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async votes(approvalId) {
      const res = await service.votes(approvalId);
      if (!res.ok) return toErrorResult(res.error);
      const { policy, votes } = res.value;
      return {
        status: SUCCESS_STATUS.approvalVotes,
        body: {
          policy_version: policy?.version ?? null,
          required_approvals: policy?.requiredApprovals ?? 1,
          votes: votes.map((v) => ({
            user_id: v.userId,
            role: v.role,
            ...(v.comment === null ? {} : { comment: v.comment }),
            voted_at: v.votedAt.toISOString(),
          })),
        },
      };
    },
  };
}
