import type { ErrorBody, Stats, WorkflowStats } from '@relay/contract';
import type {
  StatsRequest,
  StatsService,
  WorkflowStatsRequest,
} from '../services/stats-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface StatsController {
  get(req: StatsRequest): Promise<HttpResult<Stats | ErrorBody>>;
  byWorkflow(req: WorkflowStatsRequest): Promise<HttpResult<WorkflowStats | ErrorBody>>;
}

/** succeeded / (succeeded + failed + cancelled), or null when none has ended. */
function successRate(s: {
  readonly succeeded: number;
  readonly failed: number;
  readonly cancelled: number;
}): number | null {
  const ended = s.succeeded + s.failed + s.cancelled;
  return ended === 0 ? null : s.succeeded / ended;
}

export function createStatsController(service: StatsService): StatsController {
  return {
    async get(req) {
      const res = await service.get(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, bucket, stats: s } = res.value;
      return {
        status: SUCCESS_STATUS.getStats,
        body: {
          // The validated text as sent, so microseconds come back unchanged.
          from,
          to,
          bucket,
          runs: {
            total: s.total,
            by_status: { ...s.byStatus },
            by_trigger: { ...s.byTrigger },
          },
          success_rate: successRate(s.byStatus),
          duration_ms: { p50: s.durationP50Ms, p95: s.durationP95Ms },
          ai_tokens_used: s.aiTokensUsed,
          approvals_pending: s.approvalsPending,
          series: s.series.map((b) => ({
            start: b.start.toISOString(),
            by_status: { ...b.byStatus },
          })),
        },
      };
    },
    async byWorkflow(req) {
      const res = await service.byWorkflow(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, workflows } = res.value;
      return {
        status: SUCCESS_STATUS.getWorkflowStats,
        body: {
          from,
          to,
          workflows: workflows.map((w) => ({
            workflow_id: w.workflowId,
            runs: { total: w.total, by_status: { ...w.byStatus } },
            success_rate: successRate(w.byStatus),
            duration_ms: { p50: w.durationP50Ms, p95: w.durationP95Ms },
            last_run_at: w.lastRunAt.toISOString(),
          })),
        },
      };
    },
  };
}
