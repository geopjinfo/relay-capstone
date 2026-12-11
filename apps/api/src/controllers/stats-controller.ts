import type {
  AiSpend,
  AiSpendBreakdown,
  ErrorBody,
  FailureStats,
  GradedStats,
  ProductionStats,
  WorkflowStats,
} from '@relay/contract';
import type {
  AiSpendRequest,
  SpendTotals,
  StatsRequest,
  StatsService,
  WorkflowStatsRequest,
} from '../services/stats-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface StatsController {
  get(
    req: StatsRequest,
    production: boolean,
  ): Promise<HttpResult<GradedStats | ProductionStats | ErrorBody>>;
  byWorkflow(req: WorkflowStatsRequest): Promise<HttpResult<WorkflowStats | ErrorBody>>;
  failures(req: WorkflowStatsRequest): Promise<HttpResult<FailureStats | ErrorBody>>;
  aiSpend(req: AiSpendRequest): Promise<HttpResult<AiSpend | ErrorBody>>;
  aiSpendBreakdown(req: AiSpendRequest): Promise<HttpResult<AiSpendBreakdown | ErrorBody>>;
}

function spendTotals(t: SpendTotals) {
  return {
    calls: t.calls,
    prompt_tokens: t.promptTokens,
    completion_tokens: t.completionTokens,
    cost_micros: t.costMicros,
    unpriced_calls: t.unpricedCalls,
    cache_hits: t.cacheHits,
  };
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
    async get(req, production) {
      const res = await service.get(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, bucket, stats: s } = res.value;
      const { manual, webhook, on_failure } = s.byTrigger;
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
            by_trigger: production ? { manual, webhook, on_failure } : { manual, webhook },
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
            ...(w.hourly === undefined
              ? {}
              : { hourly: { total: [...w.hourly.total], failed: [...w.hourly.failed] } }),
          })),
        },
      };
    },
    async failures(req) {
      const res = await service.failures(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, groups } = res.value;
      return {
        status: SUCCESS_STATUS.getFailureStats,
        body: {
          from,
          to,
          groups: groups.map((g) => ({
            error_code: g.errorCode,
            runs: g.runs,
            routed: g.routed,
            last_failed_at: g.lastFailedAt.toISOString(),
            workflow_ids: [...g.workflowIds],
            recent_run_ids: [...g.recentRunIds],
          })),
        },
      };
    },
    async aiSpend(req) {
      const res = await service.aiSpend(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, spend } = res.value;
      return {
        status: SUCCESS_STATUS.getAiSpend,
        body: {
          from,
          to,
          total: spendTotals(spend.total),
          workflows: spend.workflows.map((w) => ({
            workflow_id: w.workflowId,
            ...spendTotals(w),
          })),
          runs: spend.runs.map((r) => ({
            run_id: r.runId,
            workflow_id: r.workflowId,
            ...spendTotals(r),
          })),
        },
      };
    },
    async aiSpendBreakdown(req) {
      const res = await service.aiSpendBreakdown(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, breakdown } = res.value;
      return {
        status: SUCCESS_STATUS.getAiSpendBreakdown,
        body: {
          from,
          to,
          total: spendTotals(breakdown.total),
          models: breakdown.models.map((m) => ({ model: m.model, ...spendTotals(m) })),
          nodes: breakdown.nodes.map((n) => ({
            workflow_id: n.workflowId,
            node_id: n.nodeId,
            ...spendTotals(n),
          })),
          days: breakdown.days.map((d) => ({ day: d.day, ...spendTotals(d) })),
        },
      };
    },
  };
}
