import type { AiSpend, AiSpendBreakdown } from '@relay/contract';
import { dollarsFromMicros } from './format.js';
import { TIME_RANGES, toTimeRange, type TimeRange } from './run-filter.js';

/** A month-sized look by default; the api caps a window at 31 days (REQ-281). */
export const DEFAULT_USAGE_RANGE: TimeRange = '30d';

export function parseUsageRange(value: string | undefined): TimeRange {
  return toTimeRange(value) ?? DEFAULT_USAGE_RANGE;
}

/**
 * Only `from`: the api ends the window at its own clock. A browser clock off by hours can still
 * make the api refuse the window (from after its now, or over 31 days); the error banner shows why.
 */
export function usageParams(range: TimeRange, now: number): URLSearchParams {
  return new URLSearchParams({ from: new Date(now - TIME_RANGES[range].ms).toISOString() });
}

/** Micro-dollar digits as exact dollars with six places; a float would lose cents on big totals. */
export function microsToDollars(micros: string): string {
  const { whole, fraction } = dollarsFromMicros(micros);
  return `${whole}.${fraction}`;
}

/** Share of the total to one decimal, rounded down so the rows never claim more than 100%. */
export function shareOf(part: string, total: string): string {
  const whole = BigInt(total);
  if (whole === 0n) return '—';
  const tenths = (BigInt(part) * 1000n) / whole;
  return `${(tenths / 10n).toString()}.${(tenths % 10n).toString()}%`;
}

// OWASP's CSV injection list: a leading one of these runs as a formula in a spreadsheet.
const FORMULA_LEAD = /^[=+\-@\t\r]/;

export function csvCell(value: string | number): string {
  let text = String(value);
  if (FORMULA_LEAD.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const CSV_HEADER = [
  'level',
  'workflow_id',
  'run_id',
  'calls',
  'prompt_tokens',
  'completion_tokens',
  'unpriced_calls',
  'cost_usd',
  'from',
  'to',
];

type Totals = AiSpend['total'];

/** The total, each workflow and each run as one CSV, CRLF line ends as RFC 4180 asks. */
export function usageCsv(spend: AiSpend): string {
  const line = (level: string, workflowId: string, runId: string, t: Totals): string =>
    [
      level,
      workflowId,
      runId,
      t.calls,
      t.prompt_tokens,
      t.completion_tokens,
      t.unpriced_calls,
      microsToDollars(t.cost_micros),
      spend.from,
      spend.to,
    ]
      .map(csvCell)
      .join(',');
  return [
    CSV_HEADER.join(','),
    line('total', '', '', spend.total),
    ...spend.workflows.map((w) => line('workflow', w.workflow_id, '', w)),
    ...spend.runs.map((r) => line('run', r.workflow_id, r.run_id, r)),
    '',
  ].join('\r\n');
}

/** The api lists at most 100 of each, dearest first (REQ-281). */
export const SPEND_LIST_MAX = 100;

/**
 * Which lists the api cut, if any. It sends no flag, so a full list whose calls fall short of the
 * total is the sign: a list of exactly 100 that holds every call wasn't cut.
 */
export function cutLists(spend: AiSpend): 'workflows' | 'runs' | 'workflows and runs' | null {
  const cut = (rows: readonly { calls: number }[]): boolean =>
    rows.length >= SPEND_LIST_MAX && rows.reduce((sum, r) => sum + r.calls, 0) < spend.total.calls;
  const workflows = cut(spend.workflows);
  const runs = cut(spend.runs);
  if (workflows && runs) return 'workflows and runs';
  if (workflows) return 'workflows';
  return runs ? 'runs' : null;
}

const DAY_MS = 86_400_000;

/**
 * One run's spend window (REQ-418 part two): from its creation, so every call it made is in.
 * Past 30 days the api's 31-day cap would refuse an open end, so the window stops 31 days on.
 */
export function runSpendParams(
  run: { run_id: string; created_at: string },
  now: number,
): URLSearchParams {
  const params = new URLSearchParams({ runId: run.run_id, from: run.created_at });
  const created = Date.parse(run.created_at);
  if (now - created >= 30 * DAY_MS) params.set('to', new Date(created + 31 * DAY_MS).toISOString());
  return params;
}

/**
 * Whether a run's spend answer stops short of the run: its window was capped at 31 days and the
 * run went on past that. Read from the answer, so a placeholder keeps its own label.
 */
export function runSpendCapped(
  run: { created_at: string; finished_at: string | null },
  spend: { to: string },
): boolean {
  const to = Date.parse(spend.to);
  if (to - Date.parse(run.created_at) < 31 * DAY_MS - 1000) return false;
  return run.finished_at === null || Date.parse(run.finished_at) > to;
}

type Breakdown = AiSpendBreakdown;
type DaySpend = Breakdown['days'][number];

/**
 * Every UTC day the window touches, oldest first, with the api's rows where it has them and
 * zeros elsewhere (REQ-418 part four): the api leaves out days with no call, and a gap that
 * isn't drawn reads as no gap.
 */
export function fillDays(breakdown: Pick<Breakdown, 'from' | 'to' | 'days'>): DaySpend[] {
  const byDay = new Map(breakdown.days.map((d) => [d.day, d]));
  const first = Date.parse(breakdown.from.slice(0, 10));
  // `to` is exclusive, so a window ending at midnight doesn't add that day. Date.parse drops
  // microseconds, so a day the api listed past that still counts.
  const lastListed = breakdown.days.reduce((max, d) => Math.max(max, Date.parse(d.day)), 0);
  const last = Math.max(Date.parse(breakdown.to) - 1, lastListed);
  const days: DaySpend[] = [];
  for (let t = first; t <= last; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push(
      byDay.get(day) ?? {
        day,
        calls: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        cost_micros: '0',
        unpriced_calls: 0,
        cache_hits: 0,
      },
    );
  }
  return days;
}

/** A bar's width in percent of the dearest day, from digits, so big totals stay exact. */
export function barPercent(part: string, max: string): number {
  const whole = BigInt(max);
  if (whole === 0n) return 0;
  return Number((BigInt(part) * 1000n) / whole) / 10;
}

/** Whole percent, never 100 until every call hit, so a near miss doesn't read as all cached. */
export function hitRate(hits: number, calls: number): string {
  if (calls <= 0) return '0%';
  const pct = Math.floor((hits * 100) / calls);
  return `${String(pct)}%`;
}
