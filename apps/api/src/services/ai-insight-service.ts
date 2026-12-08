import type { AiInsightRepository, SpendAnomalyRepository, UnitOfWork } from '@relay/db';
import {
  computeInsights,
  insightWeek,
  type InsightBudget,
  type Insights,
} from '../lib/ai-insights.js';
import type { AiSpendForecastService } from './ai-spend-forecast-service.js';
import { fail, ok, type Result } from './result.js';

/** Flags counted for `open_anomalies`; the list is open flags first, so this counts them all short of it. */
const MAX_FLAGS = 200;

/** The week's AI spend facts and what could change (REQ-599). */
export interface AiInsightService {
  insights(asOf?: string): Promise<Result<Insights>>;
}

export function createAiInsightService(deps: {
  readonly uow: UnitOfWork<{ readonly aiInsights: AiInsightRepository }>;
  readonly forecast: AiSpendForecastService;
  /** With RELAY_SPEND_ANOMALIES: open flags become a suggestion. */
  readonly anomalies?: UnitOfWork<{
    readonly spendAnomalies: Pick<SpendAnomalyRepository, 'list'>;
  }>;
  readonly now?: () => Date;
}): AiInsightService {
  const now = deps.now ?? (() => new Date());
  return {
    async insights(asOf) {
      const clock = now();
      const at = asOf === undefined ? clock : new Date(`${asOf}T00:00:00Z`);
      if (at.getTime() > clock.getTime())
        return fail('invalid_request', 'as_of must not be after today');
      if (at.getUTCFullYear() < 1970)
        return fail('invalid_request', 'as_of must not be before 1970');
      const { from, end } = insightWeek(at);
      const read = await deps.uow.transaction(async ({ aiInsights }) =>
        ok(await aiInsights.week({ from, to: end })),
      );
      if (!read.ok) return read;
      const week = read.value;
      // Budgets as they stand now, or in the week's last instant, so its month is the week's.
      const lastInstant = new Date(Date.parse(end) - 1).toISOString();
      const forecast = await deps.forecast.forecast(asOf === undefined ? undefined : lastInstant);
      if (!forecast.ok) return forecast;
      const budgets = forecast.value.budgets.flatMap((b): InsightBudget[] =>
        b.status === 'hit' || b.status === 'will_hit'
          ? [{ scope: b.scope, workflowId: b.workflowId, status: b.status, hitOn: b.hitOn }]
          : [],
      );
      let openAnomalies: number | null = null;
      if (deps.anomalies !== undefined) {
        const flags = await deps.anomalies.transaction(async ({ spendAnomalies }) =>
          ok(await spendAnomalies.list(MAX_FLAGS)),
        );
        if (!flags.ok) return flags;
        openAnomalies = flags.value.filter((a) => a.acknowledgedAt === null).length;
      }
      return ok(computeInsights({ asOf: at, week, budgets, openAnomalies }));
    },
  };
}
