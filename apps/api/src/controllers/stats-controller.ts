import type { ErrorBody, Stats } from '@relay/contract';
import type { StatsRequest, StatsService } from '../services/stats-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface StatsController {
  get(req: StatsRequest): Promise<HttpResult<Stats | ErrorBody>>;
}

export function createStatsController(service: StatsService): StatsController {
  return {
    async get(req) {
      const res = await service.get(req);
      if (!res.ok) return toErrorResult(res.error);
      const { from, to, bucket, stats: s } = res.value;
      const ended = s.byStatus.succeeded + s.byStatus.failed + s.byStatus.cancelled;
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
          success_rate: ended === 0 ? null : s.byStatus.succeeded / ended,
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
  };
}
