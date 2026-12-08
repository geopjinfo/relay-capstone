import type { AiInsightPrice, AiInsightWeek, AiInsightWorkflow } from '@relay/db';

// AI spend insights (REQ-599, D-1741): every fact and candidate saving is computed here from the
// ledger, the forecast and the anomaly flags. Nothing is guessed, and a suggestion only names a
// setting to look at; it never changes one.

/** A suggestion's saving must reach $1 a week, so cents never make a suggestion. */
export const SAVING_FLOOR_MICROS = 1_000_000n;
/** Repair calls are worth a suggestion once they are a fifth of a workflow's week. */
export const REPAIR_SHARE = 5n;
export const MAX_SUGGESTIONS = 5;
export const TOP_WORKFLOWS = 5;
const MILLION = 1_000_000n;

export interface InsightBudget {
  readonly scope: 'workspace' | 'workflow';
  readonly workflowId: string;
  readonly status: 'hit' | 'will_hit';
  readonly hitOn: string | null;
}

export type InsightSuggestion =
  | {
      readonly kind: 'cap_repair_calls';
      readonly workflowId: string;
      readonly savingMicros: bigint;
    }
  | {
      readonly kind: 'cheaper_model';
      readonly workflowId: string;
      readonly model: string;
      readonly cheaperModel: string;
      readonly savingMicros: bigint;
    }
  | {
      readonly kind: 'budget_change';
      readonly workflowId: string | null;
      readonly status: 'hit' | 'will_hit';
      readonly hitOn: string | null;
    }
  | { readonly kind: 'review_anomalies'; readonly count: number };

export interface Insights {
  /** First and last UTC day of the week, both included. */
  readonly from: string;
  readonly to: string;
  readonly weekMicros: bigint;
  readonly priorMicros: bigint;
  /** Whole percent against the week before, or null when that week spent nothing. */
  readonly changePct: number | null;
  readonly workflows: readonly AiInsightWorkflow[];
  readonly budgets: readonly InsightBudget[];
  /** Unacknowledged anomaly flags, or null without RELAY_SPEND_ANOMALIES. */
  readonly openAnomalies: number | null;
  readonly suggestions: readonly InsightSuggestion[];
  readonly summary: string;
}

/** The 7 whole UTC days before `asOf`'s day: `from` and `end` are midnights, `end` excluded. */
export function insightWeek(asOf: Date): { from: string; end: string; to: string } {
  const end = Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate());
  const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  return {
    from: iso(end - 7 * 86_400_000),
    end: iso(end),
    to: iso(end - 86_400_000).slice(0, 10),
  };
}

/**
 * What the top model's calls cost minus their tokens at `to`'s price, rounded up: the real spend,
 * not a list price, so a saving is never more than was paid.
 */
const savingOf = (w: AiInsightWorkflow, to: AiInsightPrice): bigint =>
  BigInt(w.topModelMicros) -
  (BigInt(w.topModelPromptTokens) * BigInt(to.inputPerMillionMicros) +
    BigInt(w.topModelCompletionTokens) * BigInt(to.outputPerMillionMicros) +
    MILLION -
    1n) /
    MILLION;

// A model priced at nothing is a local or mock one, not a model to move a workflow to.
const isFree = (p: AiInsightPrice): boolean =>
  p.inputPerMillionMicros === '0' && p.outputPerMillionMicros === '0';

/** Integer percent, rounded half away from zero, so the template and the check agree. */
export function changePct(week: bigint, prior: bigint): number | null {
  if (prior === 0n) return null;
  const diff = (week - prior) * 200n;
  const half = diff >= 0n ? (diff + prior) / (2n * prior) : (diff - prior) / (2n * prior);
  return Number(half);
}

/** Dollars to the cent, half up: `$12.35`. */
export function dollars(micros: bigint): string {
  const cents = (micros + 5_000n) / 10_000n;
  return `$${String(cents / 100n)}.${String(cents % 100n).padStart(2, '0')}`;
}

function suggest(
  week: AiInsightWeek,
  budgets: readonly InsightBudget[],
  openAnomalies: number | null,
): InsightSuggestion[] {
  const saving: InsightSuggestion[] = [];
  for (const w of week.workflows) {
    const repair = BigInt(w.repairMicros);
    if (repair >= SAVING_FLOOR_MICROS && repair * REPAIR_SHARE >= BigInt(w.weekMicros)) {
      saving.push({ kind: 'cap_repair_calls', workflowId: w.workflowId, savingMicros: repair });
    }
    const top = w.topModel;
    if (top === null) continue;
    // Only a model the workspace already runs: it is priced, and someone chose it before.
    let best: { model: string; saving: bigint } | undefined;
    for (const p of week.prices) {
      const s = savingOf(w, p);
      if (
        p.model !== top &&
        !isFree(p) &&
        s >= SAVING_FLOOR_MICROS &&
        (best === undefined || s > best.saving)
      ) {
        best = { model: p.model, saving: s };
      }
    }
    if (best !== undefined) {
      saving.push({
        kind: 'cheaper_model',
        workflowId: w.workflowId,
        model: top,
        cheaperModel: best.model,
        savingMicros: best.saving,
      });
    }
  }
  saving.sort((a, b) => {
    const sa = 'savingMicros' in a ? a.savingMicros : 0n;
    const sb = 'savingMicros' in b ? b.savingMicros : 0n;
    return sa === sb ? 0 : sa > sb ? -1 : 1;
  });
  const rest: InsightSuggestion[] = budgets.map((b) => ({
    kind: 'budget_change',
    workflowId: b.scope === 'workspace' ? null : b.workflowId,
    status: b.status,
    hitOn: b.hitOn,
  }));
  if (openAnomalies !== null && openAnomalies > 0) {
    rest.push({ kind: 'review_anomalies', count: openAnomalies });
  }
  // Budgets and open flags first: they need someone now, a saving can wait a week.
  return [...rest, ...saving].slice(0, MAX_SUGGESTIONS);
}

function sentence(s: InsightSuggestion): string {
  switch (s.kind) {
    case 'cap_repair_calls':
      return `Repair calls in ${s.workflowId} cost ${dollars(s.savingMicros)}; check its schema and prompt.`;
    case 'cheaper_model':
      return `${s.workflowId} would have cost ${dollars(s.savingMicros)} less on ${s.cheaperModel} than on ${s.model}, at this week's tokens.`;
    case 'budget_change': {
      const which =
        s.workflowId === null ? 'The workspace budget' : `The budget for ${s.workflowId}`;
      const when = s.hitOn === null ? 'this month' : `on ${s.hitOn}`;
      return s.status === 'hit'
        ? `${which} was reached ${when}.`
        : `${which} will be reached ${when}.`;
    }
    case 'review_anomalies':
      return `${String(s.count)} spend ${s.count === 1 ? 'flag is' : 'flags are'} waiting to be reviewed.`;
  }
}

/** The plain summary every insight carries, and the fallback for a worded one. */
export function templateSummary(i: Omit<Insights, 'summary'>): string {
  const lines = [`AI spend from ${i.from} to ${i.to} was ${dollars(i.weekMicros)}.`];
  if (i.changePct !== null) {
    const dir = i.changePct >= 0 ? 'up' : 'down';
    lines.push(
      `That is ${dir} ${String(Math.abs(i.changePct))}% from ${dollars(i.priorMicros)} the week before.`,
    );
  }
  const [first] = i.workflows;
  if (first !== undefined) {
    lines.push(`${first.workflowId} spent the most, ${dollars(BigInt(first.weekMicros))}.`);
  }
  lines.push(...i.suggestions.map(sentence));
  if (i.suggestions.length === 0) lines.push('Nothing needs a change this week.');
  return lines.join(' ');
}

export function computeInsights(input: {
  readonly asOf: Date;
  readonly week: AiInsightWeek;
  readonly budgets: readonly InsightBudget[];
  readonly openAnomalies: number | null;
}): Insights {
  const { from, to } = insightWeek(input.asOf);
  const weekMicros = BigInt(input.week.weekMicros);
  const priorMicros = BigInt(input.week.priorMicros);
  const base = {
    from: from.slice(0, 10),
    to,
    weekMicros,
    priorMicros,
    changePct: changePct(weekMicros, priorMicros),
    workflows: input.week.workflows.slice(0, TOP_WORKFLOWS),
    budgets: input.budgets,
    openAnomalies: input.openAnomalies,
    suggestions: suggest(input.week, input.budgets, input.openAnomalies),
  };
  return { ...base, summary: templateSummary(base) };
}
