import type { AiSpend } from '@relay/contract';
import { TIME_RANGES, toTimeRange, type TimeRange } from './run-filter.js';

/** A month-sized look by default; the api caps a window at 31 days (REQ-281). */
export const DEFAULT_USAGE_RANGE: TimeRange = '30d';

export function parseUsageRange(value: string | undefined): TimeRange {
  return toTimeRange(value) ?? DEFAULT_USAGE_RANGE;
}

/** Only `from`: the api ends the window at its own clock, so a skewed browser can't cut it short. */
export function usageParams(range: TimeRange, now: number): URLSearchParams {
  return new URLSearchParams({ from: new Date(now - TIME_RANGES[range].ms).toISOString() });
}

/** Micro-dollar digits as exact dollars with six places; a float would lose cents on big totals. */
export function microsToDollars(micros: string): string {
  const digits = micros.replace(/^0+(?=\d)/, '').padStart(7, '0');
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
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
