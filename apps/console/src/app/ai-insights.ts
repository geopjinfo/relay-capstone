import type { AiInsights } from '@relay/contract';
import { formatDay } from './ai-forecast.js';
import { formatMicros } from './ai-request-filter.js';
import { hrefFor } from './router.js';

export type InsightSuggestion = AiInsights['suggestions'][number];

/** The week against the week before, as a reader says it. */
export function changeText(changePct: number | null, priorMicros: string): string {
  if (changePct === null) return 'Nothing was spent the week before.';
  const prior = formatMicros(priorMicros);
  if (changePct === 0) return `The same as the week before (${prior}).`;
  const way = changePct > 0 ? 'Up' : 'Down';
  return `${way} ${String(Math.abs(changePct))}% from ${prior} the week before.`;
}

/** The week's days as "Nov 30 to Dec 6". */
export const weekText = (from: string, to: string): string =>
  `${formatDay(from)} to ${formatDay(to)}`;

/** One suggestion in one sentence; the link next to it opens the setting it names. */
export function suggestionText(s: InsightSuggestion): string {
  switch (s.kind) {
    case 'budget_change': {
      const which =
        s.workflow_id === null ? 'The workspace budget' : `The budget for ${s.workflow_id}`;
      const when = s.hit_on === null ? '' : ` on ${formatDay(s.hit_on)}`;
      return s.status === 'hit'
        ? `${which} was reached${when}. Review it or the spend behind it.`
        : `${which} is projected to be reached${when}. Review it before then.`;
    }
    case 'review_anomalies':
      return `${String(s.count)} spend ${s.count === 1 ? 'flag is' : 'flags are'} waiting to be reviewed.`;
    case 'cap_repair_calls':
      return `Repair calls in ${s.workflow_id} cost ${formatMicros(s.saving_micros)} last week. A tighter output schema or prompt could save most of it.`;
    case 'cheaper_model':
      return `${s.workflow_id} would have cost up to ${formatMicros(s.saving_micros)} less on ${s.cheaper_model} than on ${s.model}, at last week's tokens.`;
  }
}

/**
 * Where a suggestion's setting lives: the workflow, or budgets in Settings. Built here from the
 * ids rather than taken from the api's link, so only the console's own routes are linked.
 */
export function suggestionHref(s: InsightSuggestion): string | null {
  switch (s.kind) {
    case 'cap_repair_calls':
    case 'cheaper_model':
      return hrefFor({ name: 'workflow', workflowId: s.workflow_id });
    case 'budget_change':
      return hrefFor({ name: 'settings', page: 'ai' });
    case 'review_anomalies':
      return null;
  }
}

/** The link's own name, so a list of links still says where each goes. */
export function suggestionLinkText(s: InsightSuggestion): string {
  switch (s.kind) {
    case 'budget_change':
      return 'Open AI budgets';
    case 'review_anomalies':
      return 'Open spend flags';
    case 'cap_repair_calls':
    case 'cheaper_model':
      return `Open ${s.workflow_id}`;
  }
}
