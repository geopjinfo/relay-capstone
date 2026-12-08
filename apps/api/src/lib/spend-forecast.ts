/**
 * Month-end AI spend forecast (REQ-429, D-1500): plain statistics over the cost ledger's UTC
 * days, so the same ledger and clock always give the same answer.
 */

const DAY_MS = 86_400_000;

/** Days of trailing history the forecast learns from. */
export const LOOKBACK_DAYS = 28;
/** Below this many days of history there is no projection. */
export const MIN_HISTORY_DAYS = 7;

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const toDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => toDay(dayMs(day) + n * DAY_MS);
const weekday = (day: string): number => new Date(dayMs(day)).getUTCDay();

/** Days from `from` to `to`, both included, oldest first. */
function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let ms = dayMs(from); ms <= dayMs(to); ms += DAY_MS) out.push(toDay(ms));
  return out;
}

export interface ForecastWindow {
  readonly asOf: string;
  /** The UTC day of `asOf`; it is still under way, so it is never history. */
  readonly today: string;
  readonly monthStart: string;
  /** The month's last day. */
  readonly monthEnd: string;
  readonly lookbackStart: string;
  /** The oldest instant the ledger must be read from: the month start or the lookback start. */
  readonly readFrom: string;
}

export function forecastWindow(asOf: Date): ForecastWindow {
  const today = toDay(asOf.getTime());
  const y = asOf.getUTCFullYear();
  const m = asOf.getUTCMonth();
  const monthStart = toDay(Date.UTC(y, m, 1));
  const monthEnd = toDay(Date.UTC(y, m + 1, 0));
  const lookbackStart = addDays(today, -LOOKBACK_DAYS);
  const from = monthStart < lookbackStart ? monthStart : lookbackStart;
  return {
    asOf: asOf.toISOString(),
    today,
    monthStart,
    monthEnd,
    lookbackStart,
    readFrom: new Date(dayMs(from)).toISOString(),
  };
}

/**
 * The whole days the forecast learns from: from the workspace's first ledger day (or the
 * lookback start, if later) to yesterday. A day in it with no call counts as zero spend.
 */
export function historyDays(w: ForecastWindow, firstDay: string | null): readonly string[] {
  if (firstDay === null) return [];
  const start = firstDay > w.lookbackStart ? firstDay : w.lookbackStart;
  const end = addDays(w.today, -1);
  return start > end ? [] : daysBetween(start, end);
}

export interface SeriesForecast {
  /** Micro-dollars from the month start through `asOf`. */
  readonly monthToDate: bigint;
  /** Month-end total; null without enough history, as are the band ends. */
  readonly projected: bigint | null;
  readonly low: bigint | null;
  readonly high: bigint | null;
}

interface Model {
  /** Expected spend on each day from today to the month end, today net of what it has spent. */
  readonly expected: ReadonlyMap<string, number>;
  /** One standard deviation of a day's spend. */
  readonly spread: number;
}

function model(
  spend: ReadonlyMap<string, bigint>,
  w: ForecastWindow,
  history: readonly string[],
): Model {
  const sums = [0, 0, 0, 0, 0, 0, 0];
  const counts = [0, 0, 0, 0, 0, 0, 0];
  let total = 0;
  for (const day of history) {
    const v = Number(spend.get(day) ?? 0n);
    const wd = weekday(day);
    sums[wd] = (sums[wd] ?? 0) + v;
    counts[wd] = (counts[wd] ?? 0) + 1;
    total += v;
  }
  // Seven straight days hold every weekday, so no count is zero once there is enough history.
  const average = (wd: number): number => (sums[wd] ?? 0) / Math.max(counts[wd] ?? 0, 1);
  const mean = total / history.length;
  let squares = 0;
  for (const day of history) squares += (Number(spend.get(day) ?? 0n) - mean) ** 2;
  const spread = Math.sqrt(squares / (history.length - 1));
  const expected = new Map<string, number>();
  for (const day of daysBetween(w.today, w.monthEnd)) {
    const typical = average(weekday(day));
    expected.set(
      day,
      day === w.today ? Math.max(typical - Number(spend.get(day) ?? 0n), 0) : typical,
    );
  }
  return { expected, spread };
}

function monthToDate(spend: ReadonlyMap<string, bigint>, w: ForecastWindow): bigint {
  let mtd = 0n;
  for (const [day, v] of spend) if (day >= w.monthStart && day <= w.today) mtd += v;
  return mtd;
}

/**
 * Month-to-date plus each remaining day at its weekday's trailing average, with a band of one
 * standard deviation of daily spend scaled by the square root of the days left.
 */
export function forecastSeries(
  spend: ReadonlyMap<string, bigint>,
  w: ForecastWindow,
  history: readonly string[],
): SeriesForecast {
  const mtd = monthToDate(spend, w);
  if (history.length < MIN_HISTORY_DAYS)
    return { monthToDate: mtd, projected: null, low: null, high: null };
  const { expected, spread } = model(spend, w, history);
  let rest = 0;
  for (const v of expected.values()) rest += v;
  const projected = mtd + BigInt(Math.round(rest));
  const half = BigInt(Math.round(spread * Math.sqrt(expected.size)));
  const low = projected - half;
  return {
    monthToDate: mtd,
    projected,
    low: low < mtd ? mtd : low,
    high: projected + half,
  };
}

export type BudgetStatus = 'hit' | 'will_hit' | 'within' | 'not_enough_history';

export interface BudgetOutlook {
  readonly status: BudgetStatus;
  /** The UTC day the budget was or is projected to be reached. */
  readonly hitOn: string | null;
}

/** When a monthly budget is reached: already this month, at the forecast rate, or not at all. */
export function budgetOutlook(
  limit: bigint,
  spend: ReadonlyMap<string, bigint>,
  w: ForecastWindow,
  history: readonly string[],
): BudgetOutlook {
  let spent = 0n;
  for (const day of daysBetween(w.monthStart, w.today)) {
    spent += spend.get(day) ?? 0n;
    if (spent >= limit) return { status: 'hit', hitOn: day };
  }
  if (history.length < MIN_HISTORY_DAYS) return { status: 'not_enough_history', hitOn: null };
  const { expected } = model(spend, w, history);
  // Today's actual spend is in `spent` already; `expected` holds only what today has left.
  // Rounded as forecastSeries rounds, so a budget equal to the projected total is reached.
  let rest = 0;
  for (const [day, v] of expected) {
    rest += v;
    if (spent + BigInt(Math.round(rest)) >= limit) return { status: 'will_hit', hitOn: day };
  }
  return { status: 'within', hitOn: null };
}
