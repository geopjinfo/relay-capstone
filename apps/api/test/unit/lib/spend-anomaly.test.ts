import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FLOOR_MICROS,
  detectAnomalies,
  judgedDay,
  MAX_SCORE,
  median,
  robustScore,
  type DayMetrics,
  type SubjectDays,
} from '../../../src/lib/spend-anomaly.js';

// REQ-598, D-1611: spend anomaly flags on fixed ledgers, every number worked out by hand.

const DAY_MS = 86_400_000;
const JUDGED = '2026-12-07';
const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

const DOLLAR = 1_000_000;

/** A day of `runs` runs, each one call of `tokens` tokens on `model`, costing `dollars` in all. */
function day(
  d: string,
  dollars: number,
  over: Partial<Omit<DayMetrics, 'day' | 'costMicros'>> = {},
): DayMetrics {
  return {
    day: d,
    costMicros: BigInt(Math.round(dollars * DOLLAR)),
    runs: 10,
    calls: 10,
    tokens: 10_000,
    laterCalls: 0,
    topModel: 'gpt-6-luna',
    ...over,
  };
}

/** `n` history days before JUDGED, costing `cost(i)` (i = 0 the oldest), then JUDGED itself. */
function series(
  n: number,
  cost: (i: number) => number,
  today: DayMetrics,
  kind: SubjectDays['kind'] = 'workflow',
): SubjectDays {
  const days: DayMetrics[] = [];
  for (let i = 0; i < n; i += 1) days.push(day(addDays(JUDGED, i - n), cost(i)));
  days.push(today);
  return { kind, subject: kind === 'workflow' ? 'wf_triage' : 'gpt-6-luna', days };
}

describe('robust score (REQ-598)', () => {
  it('REQ-598: is 0.6745 (x - median) / MAD, and 0 at or below the median', () => {
    // History 1..9: median 5, deviations 4,3,2,1,0,1,2,3,4 → MAD 2. (13 - 5) * 0.6745 / 2 = 2.698.
    const h = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    expect(median(h)).toBe(5);
    expect(robustScore(13, h)).toBe(2.7);
    expect(robustScore(5, h)).toBe(0);
    expect(robustScore(2, h)).toBe(0);
  });

  it('REQ-598: falls back to the mean absolute deviation when half the history is the same', () => {
    // History: six 10s and two 20s. Median 10, MAD 0; mean deviation 20 / 8 = 2.5.
    // (30 - 10) / (1.2533 * 2.5) = 6.38.
    expect(robustScore(30, [10, 10, 10, 10, 10, 10, 20, 20])).toBe(6.38);
  });

  it('REQ-598: scores a rise of a quarter over a history with no spread at the ceiling', () => {
    const flat = [10, 10, 10, 10, 10, 10, 10];
    expect(robustScore(12.5, flat)).toBe(MAX_SCORE);
    // A drift of under a quarter isn't news, however flat the history was.
    expect(robustScore(12, flat)).toBe(0);
    expect(robustScore(10, flat)).toBe(0);
  });
});

describe('detectAnomalies (REQ-598)', () => {
  it('REQ-598: flags nothing on a flat series', () => {
    const s = series(28, () => 20, day(JUDGED, 20));
    expect(detectAnomalies([s], { day: JUDGED })).toEqual([]);
  });

  it('REQ-598: flags nothing on a steadily growing series', () => {
    // $1 more each day: day 28 at $30 against 2..29. Median 15.5, MAD 7 → 0.6745 * 14.5 / 7 = 1.4.
    const s = series(28, (i) => 2 + i, day(JUDGED, 30));
    expect(detectAnomalies([s], { day: JUDGED })).toEqual([]);
  });

  it('REQ-598: flags a spike in daily spend and names more runs as the driver', () => {
    // History alternates $19 and $21 (median 20, MAD 1). The day spends $60 on 30 runs.
    const s = series(
      28,
      (i) => (i % 2 === 0 ? 19 : 21),
      day(JUDGED, 60, { runs: 30, calls: 30, tokens: 30_000 }),
    );
    const flags = detectAnomalies([s], { day: JUDGED });
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      kind: 'workflow',
      subject: 'wf_triage',
      day: JUDGED,
      metric: 'daily_spend',
      valueMicros: 60_000_000n,
      medianMicros: 20_000_000n,
      score: 26.98,
      driver: 'more_runs',
      factors: { runs: 3, calls_per_run: 1, tokens_per_call: 1, cost_per_token: 1 },
    });
  });

  it('REQ-598: flags cost per run as well when each run got dearer, and names more tokens', () => {
    // Same 10 runs and calls, but each call used 4x the tokens: spend and cost per run jump 4x.
    const s = series(28, (i) => (i % 2 === 0 ? 19 : 21), day(JUDGED, 80, { tokens: 40_000 }));
    const flags = detectAnomalies([s], { day: JUDGED });
    expect(flags.map((f) => [f.metric, f.driver])).toEqual([
      ['daily_spend', 'more_tokens_per_call'],
      ['cost_per_run', 'more_tokens_per_call'],
    ]);
    expect(flags[1]).toMatchObject({ valueMicros: 8_000_000n, medianMicros: 2_000_000n });
  });

  it('REQ-598: names repair calls when runs made more calls each', () => {
    // Three calls a run instead of one, each the usual size and price.
    const today = day(JUDGED, 60, { calls: 30, laterCalls: 20, tokens: 30_000 });
    const s = series(28, (i) => (i % 2 === 0 ? 19 : 21), today);
    const [flag] = detectAnomalies([s], { day: JUDGED });
    expect(flag?.driver).toBe('repair_calls');
    expect(flag?.factors).toEqual({
      runs: 1,
      calls_per_run: 3,
      tokens_per_call: 1,
      cost_per_token: 1,
    });
  });

  it('REQ-598: names a pricier model when a workflow fell back to another model', () => {
    const today = day(JUDGED, 100, { topModel: 'big-model' });
    const [flag] = detectAnomalies([series(28, (i) => (i % 2 === 0 ? 19 : 21), today)], {
      day: JUDGED,
    });
    expect(flag?.driver).toBe('pricier_model');
    expect(flag?.factors).toMatchObject({ cost_per_token: 5 });
  });

  it('REQ-598: names a price change when the same model got dearer per token', () => {
    const today = day(JUDGED, 100);
    const [flag] = detectAnomalies([series(28, (i) => (i % 2 === 0 ? 19 : 21), today, 'model')], {
      day: JUDGED,
    });
    expect(flag).toMatchObject({ kind: 'model', subject: 'gpt-6-luna', driver: 'price_change' });
  });

  it('REQ-598: says unclear when no single driver moved by a quarter', () => {
    // Every factor up by a fifth: 1.2^4 = 2.07x spend, past the threshold, but no factor ≥ 1.25.
    // 12 runs, 14.4 calls, 17,280 tokens, at 2,400 micros a token: $41.47.
    const today = day(JUDGED, 41.472, { runs: 12, calls: 14.4, tokens: 17_280 });
    const flags = detectAnomalies([series(28, (i) => (i % 2 === 0 ? 19 : 21), today)], {
      day: JUDGED,
    });
    expect(flags[0]).toMatchObject({ metric: 'daily_spend', driver: 'unclear' });
  });

  it('REQ-598: never flags a day below the spend floor, however far it rose', () => {
    // 1 cent a day, then 90 cents: a 90x rise, under the $1 floor.
    const cents = series(28, () => 0.01, day(JUDGED, 0.9));
    expect(detectAnomalies([cents], { day: JUDGED })).toEqual([]);
    expect(DEFAULT_FLOOR_MICROS).toBe(1_000_000n);
    // The same rise from $1 a day to $90 is flagged.
    const dollars = series(28, () => 1, day(JUDGED, 90));
    expect(detectAnomalies([dollars], { day: JUDGED }).length).toBeGreaterThan(0);
  });

  it("REQ-598: counts a missing day as zero spend, from the subject's first day", () => {
    // Seen on 7 of the 14 days since it started, $20 each: history median is 10 (seven 0s, seven
    // 20s), MAD 10, so $40 scores 0.6745 * 30 / 10 = 2.02 and isn't flagged at 3.5. Twice the
    // runs keep cost per run where it was.
    const days: DayMetrics[] = [];
    for (let i = 14; i >= 1; i -= 1) if (i % 2 === 0) days.push(day(addDays(JUDGED, -i), 20));
    days.push(day(JUDGED, 40, { runs: 20, calls: 20, tokens: 20_000 }));
    const s: SubjectDays = { kind: 'workflow', subject: 'wf_a', days };
    expect(detectAnomalies([s], { day: JUDGED, threshold: 3.5 })).toEqual([]);
    expect(detectAnomalies([s], { day: JUDGED, threshold: 2 })[0]).toMatchObject({
      metric: 'daily_spend',
      medianMicros: 10_000_000n,
      score: 2.02,
    });
  });

  it('REQ-598: needs 7 days of history, and 7 days with runs for cost per run', () => {
    const short = series(6, () => 20, day(JUDGED, 200));
    expect(detectAnomalies([short], { day: JUDGED })).toEqual([]);
    const seven = series(7, () => 20, day(JUDGED, 200));
    expect(detectAnomalies([seven], { day: JUDGED }).map((f) => f.metric)).toEqual([
      'daily_spend',
      'cost_per_run',
    ]);
  });

  it('REQ-598: reads only the 28 days before the judged day', () => {
    // A $500 day 29 days back would lift the median if it were read; it isn't.
    const s = series(28, () => 20, day(JUDGED, 20));
    const old: SubjectDays = { ...s, days: [day(addDays(JUDGED, -29), 500), ...s.days] };
    expect(detectAnomalies([old], { day: JUDGED })).toEqual([]);
    const spike = { ...old, days: [...old.days.slice(0, -1), day(JUDGED, 60)] };
    expect(detectAnomalies([spike], { day: JUDGED })[0]).toMatchObject({
      medianMicros: 20_000_000n,
    });
  });

  it('REQ-598: skips a subject with no row on the judged day', () => {
    const s = series(28, () => 20, day(addDays(JUDGED, -1), 20));
    expect(detectAnomalies([{ ...s, days: s.days.slice(0, -1) }], { day: JUDGED })).toEqual([]);
  });

  it('REQ-598: judges the last whole UTC day before the clock', () => {
    expect(judgedDay(new Date('2026-12-08T00:00:00Z'))).toBe('2026-12-07');
    expect(judgedDay(new Date('2026-12-08T23:59:59Z'))).toBe('2026-12-07');
    // 21:00 on the 7th at UTC-5 is already the 8th in UTC.
    expect(judgedDay(new Date('2026-12-08T02:00:00Z'))).toBe('2026-12-07');
  });
});
