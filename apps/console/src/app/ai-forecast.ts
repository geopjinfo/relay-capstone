import type { AiSpendForecast } from '@relay/contract';
import { formatMicros } from './ai-request-filter.js';

export type ForecastBudget = AiSpendForecast['budgets'][number];

const DAY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** A UTC calendar day as "Nov 25", in UTC so no time zone moves it a day. */
export function formatDay(day: string): string {
  return DAY.format(Date.parse(`${day}T00:00:00Z`));
}

/** The budget's name as a reader says it. */
export function budgetName(b: ForecastBudget): string {
  return b.scope === 'workspace' ? 'Workspace budget' : `Budget for ${b.workflow_id}`;
}

/** What the forecast says about one budget, in one sentence. */
export function budgetOutlookText(b: ForecastBudget): string {
  switch (b.status) {
    // The api always dates these two, but a missing day must not throw during render.
    case 'hit':
      return b.hit_on === null ? 'Reached this month.' : `Reached on ${formatDay(b.hit_on)}.`;
    case 'will_hit':
      return b.hit_on === null
        ? 'Projected to be reached this month.'
        : `Projected to be reached on ${formatDay(b.hit_on)}.`;
    case 'within':
      return 'Projected to stay within it this month.';
    case 'not_enough_history':
      return 'Not enough history to project yet.';
  }
}

/**
 * What a budget that needs a look does to steps (REQ-417 part two): the worker holds each AI
 * step's cost first and stops the step when it doesn't fit. Null for one that needs no look.
 */
export function budgetConsequenceText(b: ForecastBudget): string | null {
  if (b.status !== 'hit' && b.status !== 'will_hit') return null;
  const where = b.scope === 'workspace' ? 'this workspace' : b.workflow_id;
  const stops = `AI steps in ${where} ${b.status === 'hit' ? 'now stop' : 'stop'} before calling the model (ai_budget_exceeded), and their runs fail.`;
  return b.status === 'hit' ? stops : `Once it is reached, ${stops}`;
}

/** Budgets that need a look first: reached, then soonest to be reached, then the rest. */
export function budgetsByUrgency(budgets: readonly ForecastBudget[]): ForecastBudget[] {
  const rank = (b: ForecastBudget): number =>
    b.status === 'hit' ? 0 : b.status === 'will_hit' ? 1 : 2;
  return budgets
    .map((b, i) => ({ b, i }))
    .sort(
      (x, y) =>
        rank(x.b) - rank(y.b) || (x.b.hit_on ?? '').localeCompare(y.b.hit_on ?? '') || x.i - y.i,
    )
    .map(({ b }) => b);
}

/** "$1.20 to $1.50", or null when there is no projection. */
export function bandText(f: AiSpendForecast['total']): string | null {
  if (f.low_micros === null || f.high_micros === null) return null;
  return `${formatMicros(f.low_micros)} to ${formatMicros(f.high_micros)}`;
}

/** How the projection was made, from the days of history the api says it learned from. */
export function methodText(historyDays: number): string {
  return historyDays < 7
    ? `A projection needs 7 days of history; there are ${String(historyDays)} so far.`
    : `Each day left is expected to cost what that weekday averaged over the last ${String(historyDays)} days.`;
}
