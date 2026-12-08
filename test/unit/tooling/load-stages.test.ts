import { describe, expect, it } from 'vitest';
import {
  parseStages,
  refusalCode,
  refusalsByCode,
  stageReport,
  type Stage,
  type Trace,
} from '../../../scripts/load-stages.mjs';

// REQ-275: the saturation scenario's arithmetic, checked without a running stack.

const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();

/** A stage of `n` accepted triggers from `from` to `to` ms, run ids `prefix-0..n-1`. */
function stage(
  rate: number,
  from: number,
  to: number,
  n: number,
  prefix: string,
  refused = 0,
): Stage {
  return {
    rate,
    from: T0 + from,
    to: T0 + to,
    responses: [
      ...Array.from({ length: n }, (_, i) => ({
        status: 202,
        json: { run_id: `${prefix}-${String(i)}` },
        ms: 10 + i,
      })),
      ...Array.from({ length: refused }, () => ({ status: 503, ms: 2 })),
    ],
  };
}

/** Runs `prefix-0..n-1`, created at `created`, started `wait` ms later, finished at `finished(i)`. */
function runs(
  prefix: string,
  n: number,
  created: number,
  wait: number,
  finished: (i: number) => number,
): Trace[] {
  return Array.from({ length: n }, (_, i) => ({
    run_id: `${prefix}-${String(i)}`,
    created_at: iso(created),
    started_at: iso(created + wait),
    finished_at: iso(finished(i)),
  }));
}

describe('saturation stage report (REQ-275)', () => {
  it('REQ-275: parses offered rates and refuses a list with a bad entry', () => {
    expect(parseStages('5, 10,20')).toEqual([5, 10, 20]);
    expect(parseStages('5,0')).toBeNull();
    expect(parseStages('5,x')).toBeNull();
    expect(parseStages('')).toBeNull();
  });

  it('REQ-275: a stage that keeps up, then one that falls behind, gives the sustained rate and the peak', () => {
    // Stage 1: 10 s at 10 rps, all 100 finish inside it. Stage 2: 10 s at 20 rps, 200 admitted,
    // only 120 finish inside it; the rest finish after the test window.
    const stages = [stage(10, 0, 10_000, 100, 'a'), stage(20, 10_000, 20_000, 200, 'b')];
    const traces = [
      ...runs('a', 100, 500, 100, (i) => 1_000 + i * 80),
      ...runs('b', 200, 10_500, 3_000, (i) => (i < 120 ? 11_000 + i * 70 : 25_000)),
    ];
    const r = stageReport(stages, traces);
    expect(
      r.stages.map((s) => [s.offered_rps, s.admitted_rps, s.completed_rps, s.kept_up]),
    ).toEqual([
      [10, 10, 10, true],
      [20, 20, 12, false],
    ]);
    expect(r.sustained_rps).toBe(10);
    expect(r.peak_completed_rps).toBe(12);
    expect(r.stages[1]?.schedule_to_start_ms).toMatchObject({ n: 200, p50: 3_000, p99: 3_000 });
  });

  it('REQ-275: refused triggers count in the status mix but not in admissions or latency', () => {
    const r = stageReport(
      [stage(10, 0, 10_000, 80, 'c', 20)],
      runs('c', 80, 0, 50, (i) => 100 + i * 100),
    );
    const only = r.stages[0];
    expect(only?.responses_by_status).toEqual({ '202': 80, '503': 20 });
    expect(only?.admitted_rps).toBe(8);
    expect(only?.trigger_latency_ms.n).toBe(80);
    expect(only?.kept_up).toBe(true);
  });

  it('REQ-275: a run carried over from an earlier stage counts as throughput where it finishes', () => {
    const stages = [stage(5, 0, 10_000, 50, 'd'), stage(5, 10_000, 20_000, 0, 'e')];
    const traces = runs('d', 50, 0, 100, (i) => (i < 25 ? 1_000 + i * 300 : 12_000 + i * 100));
    const r = stageReport(stages, traces);
    expect(r.stages.map((s) => s.completed_rps)).toEqual([2.5, 2.5]);
    // Its runs started within 100 ms, so it kept up although half finished after its window.
    expect(r.stages[0]?.kept_up).toBe(true);
    expect(r.sustained_rps).toBe(5);
  });
  it('REQ-275: sustained is the last rate before the first stage that fell behind, even if a later one recovers', () => {
    const stages = [
      stage(5, 0, 10_000, 10, 'f'),
      stage(10, 10_000, 20_000, 10, 'g'),
      stage(2, 20_000, 30_000, 10, 'h'),
    ];
    const traces = [
      ...runs('f', 10, 0, 100, () => 1_000),
      ...runs('g', 10, 10_000, 5_000, () => 16_000),
      ...runs('h', 10, 20_000, 100, () => 21_000),
    ];
    const r = stageReport(stages, traces);
    expect(r.stages.map((s) => s.kept_up)).toEqual([true, false, true]);
    expect(r.sustained_rps).toBe(5);
  });

  it('REQ-275: a p95 of exactly 2 s still keeps up; a stage that admitted nothing does not', () => {
    const r = stageReport(
      [stage(4, 0, 10_000, 10, 'i'), stage(8, 10_000, 20_000, 0, 'j', 80)],
      runs('i', 10, 0, 2_000, () => 3_000),
    );
    expect(r.stages[0]?.kept_up).toBe(true);
    expect(r.stages[1]).toMatchObject({ kept_up: false, admitted_rps: 0 });
    expect(r.stages[1]?.schedule_to_start_ms.p95).toBeNull();
  });

  it('REQ-275: a run that never started or never settled makes its stage fall behind', () => {
    const traces = runs('k', 9, 0, 100, () => 1_000);
    // k-9 was admitted but is missing from the settled traces; k-8 never started.
    const r = stageReport(
      [stage(5, 0, 10_000, 10, 'k')],
      [
        ...traces.slice(0, 8),
        { run_id: 'k-8', created_at: iso(0), started_at: null, finished_at: null },
      ],
    );
    expect(r.stages[0]).toMatchObject({ unsettled: 2, kept_up: false });
    expect(r.sustained_rps).toBeNull();
  });

  it('REQ-588: refusals are counted by status and api error code, so admission and overload 503s differ', () => {
    const responses = [
      { status: 202, json: { run_id: 'a' }, ms: 5 },
      { status: 503, json: { error: { code: 'queue_full' } }, ms: 2 },
      { status: 503, json: { error: { code: 'queue_full' } }, ms: 2 },
      { status: 503, json: { error: { code: 'database_failure' } }, ms: 900 },
      // The mock world's and older answers put the code straight under error.
      { status: 429, json: { error: 'rate_limited' }, ms: 1 },
      { status: 'error:TypeError', ms: 10_000 },
      { status: 502, json: undefined, ms: 3 },
    ];
    expect(refusalsByCode(responses)).toEqual({
      '503 queue_full': 2,
      '503 database_failure': 1,
      '429 rate_limited': 1,
      'error:TypeError no_code': 1,
      '502 no_code': 1,
    });
    expect(refusalCode({ status: 503, json: { error: { code: 'queue_full' } }, ms: 1 })).toBe(
      '503 queue_full',
    );
    const r = stageReport([{ rate: 1, from: T0, to: T0 + 1_000, responses }], []);
    expect(r.stages[0]?.refusals_by_code).toEqual(refusalsByCode(responses));
  });
});
