import type { ApprovalSlaResponse, ApprovalStatsResponse, ErrorBody } from '@relay/contract';
import type { ApprovalSlaService, PendingGateView } from '../services/approval-sla-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface ApprovalSlaController {
  pending(limit: number): Res<ApprovalSlaResponse>;
  stats(days: number): Res<ApprovalStatsResponse>;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** The first deadline: escalation comes before expiry by the policy's own rule. */
const dueOf = (g: PendingGateView): Date | null => g.escalatesAt ?? g.expiresAt;

export function createApprovalSlaController(service: ApprovalSlaService): ApprovalSlaController {
  return {
    async pending(limit) {
      const res = await service.pending(limit);
      if (!res.ok) return toErrorResult(res.error);
      const { at, gates } = res.value;
      return {
        status: SUCCESS_STATUS.approvalSla,
        body: {
          at: at.toISOString(),
          pending: gates.map((g) => {
            const due = dueOf(g);
            return {
              approval_id: g.approvalId,
              run_id: g.runId,
              workflow_id: g.workflowId,
              node_id: g.nodeId,
              opened_at: g.openedAt.toISOString(),
              waiting_seconds: g.waitingSeconds,
              due_at: iso(due),
              overdue: g.overdue,
              escalates_at: iso(g.escalatesAt),
              expires_at: iso(g.expiresAt),
              escalated_to: [...g.escalatedTo],
              policy:
                g.policy === null
                  ? null
                  : {
                      version: g.policy.version,
                      required_approvals: g.policy.requiredApprovals,
                      approvals: g.policy.approvals,
                      approvers: g.policy.approvers.map((p) => ({
                        user_id: p.userId,
                        email: p.email,
                      })),
                      assignee_input_path: g.policy.assigneeInputPath,
                      remind_every_seconds: g.policy.remindEverySeconds,
                    },
            };
          }),
        },
      };
    },
    async stats(days) {
      const res = await service.stats(days);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.approvalStats,
        body: {
          days,
          workflows: res.value.map((w) => ({
            workflow_id: w.workflowId,
            decided: w.decided,
            median_seconds: w.medianSeconds,
            p95_seconds: w.p95Seconds,
            expired: w.expired,
            pending: w.pending,
          })),
        },
      };
    },
  };
}
