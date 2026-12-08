/**
 * AI spend anomaly flags (REQ-598, D-1611): a robust z-score against the trailing 28-day median,
 * so one odd day in the history can't hide or fake the next one. Plain statistics: the same
 * ledger always gives the same flags.
 */

const DAY_MS = 86_400_000;

export const HISTORY_DAYS = 28;
/** A subject needs this many history days (or days with runs, for cost per run) to be judged. */
export const MIN_HISTORY_DAYS = 7;
/** The robust z-score a day must reach. 3.5 is Iglewicz and Hoaglin's usual outlier cut. */
export const DEFAULT_THRESHOLD = 3.5;
/** $1 a day: a subject spending less than this on the day is never flagged, so cents don't alert. */
export const DEFAULT_FLOOR_MICROS = 1_000_000n;
/** The stored score's ceiling: a history with no spread at all has no finite z-score. */
export const MAX_SCORE = 999.99;
/**
 * A driver must have moved by at least a quarter to be named, and over a history with no spread
 * at all a day must sit a quarter above it to score: otherwise a cent's drift would alert.
 */
const MIN_RATIO = 1.25;

export type AnomalyKind = 'workflow' | 'model';
export type AnomalyMetric = 'daily_spend' | 'cost_per_run';
export type AnomalyDriver =
  | 'more_runs'
  | 'more_tokens_per_call'
  | 'repair_calls'
  | 'pricier_model'
  | 'price_change'
  | 'unclear';

export interface DayMetrics {
  readonly day: string;
  readonly costMicros: bigint;
  readonly runs: number;
  readonly calls: number;
  readonly tokens: number;
  readonly laterCalls: number;
  readonly topModel: string;
}

export interface SubjectDays {
  readonly kind: AnomalyKind;
  readonly subject: string;
  /** Days with ledger rows; a missing day spent nothing. */
  readonly days: readonly DayMetrics[];
}

export interface AnomalyOptions {
  /** The UTC day judged, `YYYY-MM-DD`. */
  readonly day: string;
  readonly threshold?: number;
  readonly floorMicros?: bigint;
}

/** Each factor is the day's value over its trailing median; absent when either side is undefined. */
export interface AnomalyFactors {
  readonly runs?: number;
  readonly calls_per_run?: number;
  readonly tokens_per_call?: number;
  readonly cost_per_token?: number;
}

export interface AnomalyFlag {
  readonly kind: AnomalyKind;
  readonly subject: string;
  readonly day: string;
  readonly metric: AnomalyMetric;
  readonly valueMicros: bigint;
  readonly medianMicros: bigint;
  readonly score: number;
  readonly driver: AnomalyDriver;
  readonly factors: AnomalyFactors;
}

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const toDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const round2 = (v: number): number => Math.round(v * 100) / 100;

export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const at = (i: number): number => s[i] ?? 0;
  return s.length % 2 === 1 ? at(mid) : (at(mid - 1) + at(mid)) / 2;
}

/**
 * How far `x` sits above the history, in robust standard deviations: 0.6745 (x - median) / MAD.
 * When half the history is identical the MAD is 0, so the mean absolute deviation stands in
 * (1.2533 scales it to a standard deviation); a history with no spread at all scores a rise
 * of a quarter or more at the ceiling and anything less at 0.
 */
export function robustScore(x: number, history: readonly number[]): number {
  const m = median(history);
  if (x <= m) return 0;
  const deviations = history.map((v) => Math.abs(v - m));
  const mad = median(deviations);
  if (mad > 0) return Math.min(MAX_SCORE, round2((0.6745 * (x - m)) / mad));
  const meanAd = deviations.reduce((a, b) => a + b, 0) / deviations.length;
  if (meanAd > 0) return Math.min(MAX_SCORE, round2((x - m) / (1.2533 * meanAd)));
  return x >= m * MIN_RATIO ? MAX_SCORE : 0;
}

/** The value per run on a day, or undefined on a day without runs. */
const perRun = (v: number, d: DayMetrics): number | undefined =>
  d.runs > 0 ? v / d.runs : undefined;
const ratio = (x: number | undefined, history: readonly number[]): number | undefined => {
  if (x === undefined || history.length === 0) return undefined;
  const m = median(history);
  return m > 0 ? round2(x / m) : undefined;
};
const defined = (vs: readonly (number | undefined)[]): number[] =>
  vs.filter((v): v is number => v !== undefined);

/** The model a history used most days; the first in name order on a tie. */
function usualModel(history: readonly DayMetrics[]): string | undefined {
  const counts = new Map<string, number>();
  for (const d of history) counts.set(d.topModel, (counts.get(d.topModel) ?? 0) + 1);
  let best: string | undefined;
  let bestCount = 0;
  for (const [model, n] of [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (n > bestCount) [best, bestCount] = [model, n];
  }
  return best;
}

/**
 * What moved the most, as the day over its trailing median. Spend is runs x calls per run x
 * tokens per call x cost per token, so each factor is one driver: more runs (spend only, since
 * runs cancel out of cost per run), more calls per run (repair calls), more tokens per call, or a
 * dearer token. A dearer token on a workflow whose usual model changed is a pricier model;
 * otherwise it is a price change. Nothing up by a quarter is `unclear`.
 */
function driverOf(
  metric: AnomalyMetric,
  kind: AnomalyKind,
  today: DayMetrics,
  history: readonly DayMetrics[],
  factors: AnomalyFactors,
): AnomalyDriver {
  const priceDriver: AnomalyDriver =
    kind === 'workflow' && usualModel(history) !== today.topModel
      ? 'pricier_model'
      : 'price_change';
  const runsCandidate: [AnomalyDriver, number | undefined] = ['more_runs', factors.runs];
  const candidates: [AnomalyDriver, number | undefined][] = [
    ...(metric === 'daily_spend' ? [runsCandidate] : []),
    ['repair_calls', factors.calls_per_run],
    ['more_tokens_per_call', factors.tokens_per_call],
    [priceDriver, factors.cost_per_token],
  ];
  let best: AnomalyDriver = 'unclear';
  let bestRatio = 0;
  // The largest move wins; on a tie the earlier candidate stays.
  for (const [driver, r] of candidates) {
    if (r !== undefined && r >= MIN_RATIO && r > bestRatio) {
      best = driver;
      bestRatio = r;
    }
  }
  return best;
}

function factorsOf(today: DayMetrics, history: readonly DayMetrics[]): AnomalyFactors {
  const withRuns = history.filter((d) => d.runs > 0);
  const priced = history.filter((d) => d.tokens > 0);
  const out: Record<string, number> = {};
  const put = (name: keyof AnomalyFactors, v: number | undefined): void => {
    if (v !== undefined) out[name] = v;
  };
  put(
    'runs',
    ratio(
      today.runs,
      withRuns.map((d) => d.runs),
    ),
  );
  put(
    'calls_per_run',
    ratio(perRun(today.calls, today), defined(withRuns.map((d) => perRun(d.calls, d)))),
  );
  const perCall = (d: DayMetrics): number | undefined =>
    d.calls > 0 ? d.tokens / d.calls : undefined;
  put('tokens_per_call', ratio(perCall(today), defined(history.map(perCall))));
  put(
    'cost_per_token',
    ratio(
      today.tokens > 0 ? Number(today.costMicros) / today.tokens : undefined,
      priced.map((d) => Number(d.costMicros) / d.tokens),
    ),
  );
  return out;
}

/**
 * The flags for one day. History is the 28 days before it, from the subject's first day in that
 * window: a missing day spent nothing. Spend needs 7 such days; cost per run needs 7 days with
 * runs. A subject is judged only when it spent at least the floor on the day.
 */
export function detectAnomalies(
  subjects: readonly SubjectDays[],
  opts: AnomalyOptions,
): AnomalyFlag[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const floor = opts.floorMicros ?? DEFAULT_FLOOR_MICROS;
  const judged = dayMs(opts.day);
  const start = judged - HISTORY_DAYS * DAY_MS;
  const flags: AnomalyFlag[] = [];
  for (const s of subjects) {
    const byDay = new Map(s.days.map((d) => [d.day, d]));
    const today = byDay.get(opts.day);
    if (today === undefined || today.costMicros < floor) continue;
    const history = s.days.filter((d) => dayMs(d.day) >= start && dayMs(d.day) < judged);
    const first = history[0];
    if (first === undefined) continue;
    const spendHistory: number[] = [];
    for (let ms = dayMs(first.day); ms < judged; ms += DAY_MS) {
      spendHistory.push(Number(byDay.get(toDay(ms))?.costMicros ?? 0n));
    }
    const factors = factorsOf(today, history);
    const judge = (metric: AnomalyMetric, x: number, past: readonly number[]): void => {
      if (past.length < MIN_HISTORY_DAYS) return;
      const score = robustScore(x, past);
      if (score < threshold) return;
      flags.push({
        kind: s.kind,
        subject: s.subject,
        day: opts.day,
        metric,
        valueMicros: BigInt(Math.round(x)),
        medianMicros: BigInt(Math.round(median(past))),
        score,
        driver: driverOf(metric, s.kind, today, history, factors),
        factors,
      });
    };
    judge('daily_spend', Number(today.costMicros), spendHistory);
    const todayPerRun = perRun(Number(today.costMicros), today);
    if (todayPerRun !== undefined) {
      judge(
        'cost_per_run',
        todayPerRun,
        defined(history.map((d) => perRun(Number(d.costMicros), d))),
      );
    }
  }
  return flags;
}

/** The last whole UTC day before `now`: the day a sweep at `now` judges. */
export function judgedDay(now: Date): string {
  return toDay(Math.floor(now.getTime() / DAY_MS) * DAY_MS - DAY_MS);
}
