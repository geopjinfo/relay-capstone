import { describe, expect, it } from 'vitest';
import {
  budgetOutlook,
  forecastSeries,
  forecastWindow,
  historyDays,
  type ForecastWindow,
} from '../../../src/lib/spend-forecast.js';

// REQ-429, D-1500: a weekday-aware trailing forecast over the cost ledger's UTC days, on fixed
// ledgers so every number is worked out by hand.

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** `n` days ending the day before `end`, each costing what `cost(day)` says. */
function ledger(end: string, n: number, cost: (day: string) => bigint): Map<string, bigint> {
  const m = new Map<string, bigint>();
  for (let i = n; i >= 1; i -= 1) {
    const day = addDays(end, -i);
    m.set(day, cost(day));
  }
  return m;
}

const weekday = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();

describe('forecastWindow (REQ-429)', () => {
  it('REQ-429: takes UTC days, the calendar month and 28 trailing days from the clock', () => {
    // 23:30 at UTC-5 on the 30th is already the 1st in UTC.
    const w = forecastWindow(new Date('2026-12-01T04:30:00Z'));
    expect(w).toMatchObject({
      today: '2026-12-01',
      monthStart: '2026-12-01',
      monthEnd: '2026-12-31',
      lookbackStart: '2026-11-03',
      readFrom: '2026-11-03T00:00:00.000Z',
      asOf: '2026-12-01T04:30:00.000Z',
    });
    const late = forecastWindow(new Date('2026-02-28T23:59:59.999Z'));
    expect(late).toMatchObject({
      today: '2026-02-28',
      monthStart: '2026-02-01',
      monthEnd: '2026-02-28',
      lookbackStart: '2026-01-31',
      readFrom: '2026-01-31T00:00:00.000Z',
    });
    // Late in a long month the month start is older than the lookback, so it reads from there.
    expect(forecastWindow(new Date('2028-01-31T12:00:00Z'))).toMatchObject({
      monthStart: '2028-01-01',
      lookbackStart: '2028-01-03',
      readFrom: '2028-01-01T00:00:00.000Z',
    });
    expect(forecastWindow(new Date('2028-02-10T00:00:00Z')).monthEnd).toBe('2028-02-29');
  });

  it('REQ-429: history runs from the first ledger day or the lookback start, up to yesterday', () => {
    const w = forecastWindow(new Date('2026-11-20T10:00:00Z'));
    expect(historyDays(w, null)).toEqual([]);
    expect(historyDays(w, '2026-11-20')).toEqual([]);
    expect(historyDays(w, '2026-11-14')).toEqual([
      '2026-11-14',
      '2026-11-15',
      '2026-11-16',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
    ]);
    const all = historyDays(w, '2025-01-01');
    expect(all).toHaveLength(28);
    expect(all[0]).toBe('2026-10-23');
    expect(all.at(-1)).toBe('2026-11-19');
  });
});

describe('forecastSeries (REQ-429)', () => {
  const w: ForecastWindow = forecastWindow(new Date('2026-11-20T10:00:00Z'));
  const full = historyDays(w, '2025-01-01');

  it('REQ-429: says "not enough history" under 7 days, still giving month-to-date', () => {
    const six = historyDays(w, '2026-11-14');
    const spend = ledger('2026-11-20', 6, () => 100n);
    spend.set('2026-11-20', 40n);
    expect(forecastSeries(spend, w, six)).toEqual({
      monthToDate: 640n,
      projected: null,
      low: null,
      high: null,
    });
  });

  it('REQ-429: a flat series projects its daily rate with no band', () => {
    const spend = ledger('2026-11-20', 28, () => 1_000n);
    spend.set('2026-11-20', 400n);
    // 19 full days and 400 today; today's remaining 600 plus 10 more days at 1,000.
    expect(forecastSeries(spend, w, full)).toEqual({
      monthToDate: 19_400n,
      projected: 30_000n,
      low: 30_000n,
      high: 30_000n,
    });
  });

  it('REQ-429: weighs each weekday by its own average, so quiet weekends stay quiet', () => {
    // Weekdays cost 7,000 and weekends nothing. November 2026 has 21 weekdays.
    const cost = (d: string): bigint => (weekday(d) === 0 || weekday(d) === 6 ? 0n : 7_000n);
    const spend = ledger('2026-11-20', 28, cost);
    spend.set('2026-11-20', 7_000n);
    const f = forecastSeries(spend, w, full);
    expect(f.monthToDate).toBe(105_000n);
    expect(f.projected).toBe(147_000n);
    // A plain daily average (5,000) would have said 155,000.
    // The spread is that of the days themselves: 20 at 7,000 and 8 at 0.
    const mean = 5_000;
    const sd = Math.sqrt((20 * (7_000 - mean) ** 2 + 8 * mean ** 2) / 27);
    const half = BigInt(Math.round(sd * Math.sqrt(11)));
    expect(f.low).toBe(147_000n - half);
    expect(f.high).toBe(147_000n + half);
  });

  it('REQ-429: today counts only what is left of its expected spend, never below zero', () => {
    const spend = ledger('2026-11-20', 28, () => 1_000n);
    spend.set('2026-11-20', 5_000n);
    // Today already passed its 1,000, so only the 10 later days add.
    expect(forecastSeries(spend, w, full).projected).toBe(19_000n + 5_000n + 10_000n);
  });

  it('REQ-429: the low end never drops under month-to-date', () => {
    const cost = (d: string): bigint => (d === '2026-11-01' ? 1_000_000n : 0n);
    const spend = ledger('2026-11-20', 28, cost);
    const f = forecastSeries(spend, w, full);
    expect(f.monthToDate).toBe(1_000_000n);
    expect(f.low).toBe(1_000_000n);
    expect(f.high).not.toBeNull();
    expect((f.high ?? 0n) > (f.projected ?? 0n)).toBe(true);
  });

  it('REQ-429: zero spend forecasts zero', () => {
    expect(forecastSeries(new Map(), w, full)).toEqual({
      monthToDate: 0n,
      projected: 0n,
      low: 0n,
      high: 0n,
    });
  });

  it('REQ-429: month to date ignores days before the month even when they are history', () => {
    const early = forecastWindow(new Date('2026-12-02T00:00:00Z'));
    const spend = ledger('2026-12-02', 28, () => 10n);
    const f = forecastSeries(spend, early, historyDays(early, '2025-01-01'));
    // Only the 1st is this month; today has nothing yet; 31 days at 10 in all.
    expect(f.monthToDate).toBe(10n);
    expect(f.projected).toBe(310n);
  });

  it('REQ-429: is deterministic: the same ledger gives the same answer whatever order it is read in', () => {
    const cost = (d: string): bigint => BigInt((weekday(d) + 1) * 137);
    const a = ledger('2026-11-20', 28, cost);
    const b = new Map([...a].reverse());
    expect(forecastSeries(b, w, full)).toEqual(forecastSeries(a, w, full));
  });
});

describe('budgetOutlook (REQ-429)', () => {
  const w = forecastWindow(new Date('2026-11-20T10:00:00Z'));
  const full = historyDays(w, '2025-01-01');
  const flat = (): Map<string, bigint> => {
    const m = ledger('2026-11-20', 28, () => 1_000n);
    m.set('2026-11-20', 0n);
    return m;
  };

  it('REQ-429: a budget already passed this month names the day it was hit', () => {
    // 1,000 a day from the 1st: the 5th brings it to 5,000.
    expect(budgetOutlook(5_000n, flat(), w, full)).toEqual({ status: 'hit', hitOn: '2026-11-05' });
    expect(budgetOutlook(4_500n, flat(), w, full)).toEqual({ status: 'hit', hitOn: '2026-11-05' });
  });

  it('REQ-429: projects the day a budget will be hit at the forecast rate', () => {
    // 19,000 by the end of the 19th, then 1,000 a day from today: 25,000 lands on the 25th.
    expect(budgetOutlook(25_000n, flat(), w, full)).toEqual({
      status: 'will_hit',
      hitOn: '2026-11-25',
    });
    expect(budgetOutlook(19_500n, flat(), w, full)).toEqual({
      status: 'will_hit',
      hitOn: '2026-11-20',
    });
  });

  it('REQ-429: a budget the forecast stays under this month is never hit', () => {
    expect(budgetOutlook(30_001n, flat(), w, full)).toEqual({ status: 'within', hitOn: null });
    expect(budgetOutlook(1n, new Map(), w, full)).toEqual({ status: 'within', hitOn: null });
  });

  it('REQ-429: a budget at exactly the projected total is reached, one micro over is not', () => {
    // Every weekday averages 1,000.25 (one week at 1,001), so the 11 days left add 11,002.75,
    // which the projection rounds to 11,003. The outlook must agree with that rounded total.
    const m = ledger('2026-11-20', 28, (day) => (day < '2026-10-30' ? 1_001n : 1_000n));
    m.set('2026-11-20', 0n);
    const projected = forecastSeries(m, w, full).projected;
    expect(projected).toBe(19_000n + 11_003n);
    expect(budgetOutlook(30_003n, m, w, full)).toEqual({
      status: 'will_hit',
      hitOn: '2026-11-30',
    });
    expect(budgetOutlook(30_004n, m, w, full)).toEqual({ status: 'within', hitOn: null });
  });

  it('REQ-429: without enough history only a budget already passed has a date', () => {
    const short = historyDays(w, '2026-11-15');
    expect(budgetOutlook(25_000n, flat(), w, short)).toEqual({
      status: 'not_enough_history',
      hitOn: null,
    });
    expect(budgetOutlook(3_000n, flat(), w, short)).toEqual({ status: 'hit', hitOn: '2026-11-03' });
  });
});
