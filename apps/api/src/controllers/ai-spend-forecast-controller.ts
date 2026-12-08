import type { AiSpendForecast, ErrorBody } from '@relay/contract';
import type { SeriesForecast } from '../lib/spend-forecast.js';
import type { AiSpendForecastService } from '../services/ai-spend-forecast-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiSpendForecastController {
  forecast(asOf?: string): Promise<HttpResult<AiSpendForecast | ErrorBody>>;
}

const digits = (v: bigint | null): string | null => (v === null ? null : v.toString());

function series(f: SeriesForecast) {
  return {
    month_to_date_micros: f.monthToDate.toString(),
    projected_micros: digits(f.projected),
    low_micros: digits(f.low),
    high_micros: digits(f.high),
  };
}

export function createAiSpendForecastController(
  service: AiSpendForecastService,
): AiSpendForecastController {
  return {
    async forecast(asOf) {
      const res = await service.forecast(asOf);
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return {
        status: SUCCESS_STATUS.getAiSpendForecast,
        body: {
          as_of: v.asOf,
          month_start: v.monthStart,
          month_end: v.monthEnd,
          history_days: v.historyDays,
          total: series(v.total),
          workflows: v.workflows.map((w) => ({ workflow_id: w.workflowId, ...series(w) })),
          models: v.models.map((m) => ({ model: m.model, ...series(m) })),
          budgets: v.budgets.map((b) => ({
            scope: b.scope,
            workflow_id: b.workflowId,
            limit_micros: b.limitMicros.toString(),
            spent_micros: b.spentMicros.toString(),
            status: b.status,
            hit_on: b.hitOn,
          })),
        },
      };
    },
  };
}
