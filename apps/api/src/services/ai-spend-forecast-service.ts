import type { AiBudgetRepository, SpendDay, StatsRepository, UnitOfWork } from '@relay/db';
import {
  budgetOutlook,
  forecastSeries,
  forecastWindow,
  historyDays,
  type BudgetStatus,
  type SeriesForecast,
} from '../lib/spend-forecast.js';
import { fail, ok, type Result } from './result.js';

export interface ForecastBudgetView {
  readonly scope: 'workspace' | 'workflow';
  readonly workflowId: string;
  readonly limitMicros: bigint;
  readonly spentMicros: bigint;
  readonly status: BudgetStatus;
  readonly hitOn: string | null;
}

export interface AiSpendForecastView {
  readonly asOf: string;
  readonly monthStart: string;
  readonly monthEnd: string;
  readonly historyDays: number;
  readonly total: SeriesForecast;
  readonly workflows: readonly (SeriesForecast & { readonly workflowId: string })[];
  readonly models: readonly (SeriesForecast & { readonly model: string })[];
  readonly budgets: readonly ForecastBudgetView[];
}

/** This month's AI spend and where it is heading (REQ-429). */
export interface AiSpendForecastService {
  forecast(asOf?: string): Promise<Result<AiSpendForecastView>>;
}

const toMap = (days: readonly SpendDay[]): Map<string, bigint> =>
  new Map(days.map((d) => [d.day, BigInt(d.costMicros)]));

// The dearest projection first; month to date breaks ties, then the key, so the order is stable.
const byProjection = (
  a: SeriesForecast & { readonly key: string },
  b: SeriesForecast & { readonly key: string },
): number => {
  const pa = a.projected ?? a.monthToDate;
  const pb = b.projected ?? b.monthToDate;
  if (pa !== pb) return pa > pb ? -1 : 1;
  if (a.monthToDate !== b.monthToDate) return a.monthToDate > b.monthToDate ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
};

export function createAiSpendForecastService(deps: {
  readonly uow: UnitOfWork<{
    readonly stats: Pick<StatsRepository, 'aiSpendDays'>;
    readonly aiBudgets: Pick<AiBudgetRepository, 'list'>;
  }>;
  readonly now?: () => Date;
}): AiSpendForecastService {
  const now = deps.now ?? (() => new Date());
  return {
    forecast(asOf) {
      const clock = now();
      const at = asOf === undefined ? clock : new Date(asOf);
      // Compared at millisecond precision: a bound a few microseconds ahead of the clock is "now".
      if (at.getTime() > clock.getTime())
        return Promise.resolve(fail('invalid_request', 'asOf must not be after now'));
      // The ledger is younger than 1970, and Date.UTC reads years 0 to 99 as 1900s.
      if (at.getUTCFullYear() < 1970)
        return Promise.resolve(fail('invalid_request', 'asOf must not be before 1970'));
      const w = forecastWindow(at);
      return deps.uow.transaction(async (repos) => {
        const read = await repos.stats.aiSpendDays({ from: w.readFrom, to: w.asOf });
        const history = historyDays(w, read.firstDay);
        const total = toMap(read.total);
        const workflowDays = new Map(read.workflows.map((x) => [x.workflowId, toMap(x.days)]));
        const workflows = read.workflows
          .map((x) => ({ key: x.workflowId, ...forecastSeries(toMap(x.days), w, history) }))
          .sort(byProjection)
          .map(({ key, ...f }) => ({ workflowId: key, ...f }));
        const models = read.models
          .map((x) => ({ key: x.model, ...forecastSeries(toMap(x.days), w, history) }))
          .sort(byProjection)
          .map(({ key, ...f }) => ({ model: key, ...f }));
        // Budget limits are read as they stand now; run caps have no month to project.
        const budgets = (await repos.aiBudgets.list()).flatMap((b): ForecastBudgetView[] => {
          if (b.scope === 'run') return [];
          const spend =
            b.scope === 'workspace' ? total : (workflowDays.get(b.workflowId) ?? new Map());
          const limit = BigInt(b.limitMicros);
          return [
            {
              scope: b.scope,
              workflowId: b.workflowId,
              limitMicros: limit,
              spentMicros: forecastSeries(spend, w, []).monthToDate,
              ...budgetOutlook(limit, spend, w, history),
            },
          ];
        });
        return ok({
          asOf: w.asOf,
          monthStart: w.monthStart,
          monthEnd: w.monthEnd,
          historyDays: history.length,
          total: forecastSeries(total, w, history),
          workflows,
          models,
          budgets,
        });
      });
    },
  };
}
