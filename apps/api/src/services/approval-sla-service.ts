import type {
  ApprovalSlaRepository,
  PendingGateSla,
  UnitOfWork,
  WorkflowDecisionStats,
} from '@relay/db';
import { ok, type Result } from './result.js';

export type PendingGateView = PendingGateSla;
export type WorkflowStatsView = WorkflowDecisionStats;

export interface ApprovalSlaService {
  pending(limit: number): Promise<Result<{ at: Date; gates: readonly PendingGateView[] }>>;
  stats(days: number): Promise<Result<readonly WorkflowStatsView[]>>;
}

/**
 * Approval timing for the inbox and the overview (REQ-489): plain reads in one transaction under
 * the api's workspace, so row-level security holds them to its gates.
 */
export function createApprovalSlaService(deps: {
  readonly uow: UnitOfWork<{ readonly sla: ApprovalSlaRepository }>;
  /** RELAY_APPROVAL_POLICIES: without it decisions ignore policies, so no gate has a deadline. */
  readonly policies: boolean;
}): ApprovalSlaService {
  return {
    pending: (limit) =>
      deps.uow.transaction(async ({ sla }) => ok(await sla.pending(limit, deps.policies))),
    stats: (days) => deps.uow.transaction(async ({ sla }) => ok(await sla.stats(days))),
  };
}
