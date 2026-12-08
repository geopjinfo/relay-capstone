import type { ApprovalPreview, ApprovalPreviewRequest, ErrorBody } from '@relay/contract';
import type { ApprovalPreviewService } from '../services/approval-preview-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface ApprovalPreviewController {
  preview(
    workflowId: string,
    nodeId: string,
    body: ApprovalPreviewRequest,
  ): Promise<HttpResult<ApprovalPreview | ErrorBody>>;
}

/** Who a gate would ask (REQ-439). */
export function createApprovalPreviewController(
  service: ApprovalPreviewService,
): ApprovalPreviewController {
  return {
    async preview(workflowId, nodeId, body) {
      const res = await service.preview(workflowId, nodeId, {
        ...(body.input === undefined ? {} : { input: body.input }),
        ...(body.started_by_user_id === undefined
          ? {}
          : { startedByUserId: body.started_by_user_id }),
      });
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return {
        status: SUCCESS_STATUS.previewApprovalPolicy,
        body: {
          workflow_id: v.workflowId,
          node_id: v.nodeId,
          policy_version: v.policyVersion,
          required_approvals: v.requiredApprovals,
          assignee:
            v.assignee === null
              ? null
              : { path: v.assignee.path, value: v.assignee.value, user_id: v.assignee.userId },
          people: v.people.map((p) => ({
            user_id: p.userId,
            email: p.email,
            role: p.role,
            source: p.source,
            excluded: p.excluded,
          })),
          can_decide: v.canDecide,
          enough: v.enough,
          truncated: v.truncated,
        },
      };
    },
  };
}
