import { describe, expect, it } from 'vitest';
import { parseStepSeq, runStepHref } from '../../../src/app/run-step.js';
import { attemptView } from '../../../src/components/attempt-compare.js';
import { flatten, jsonDiff } from '../../../src/components/json-diff.js';
import {
  inWindow,
  stepSpan,
  timelineBounds,
  timelineTicks,
} from '../../../src/components/run-waterfall.js';

const at = (s: number) => new Date(Date.UTC(2026, 10, 27, 10, 0, s)).toISOString();

describe('run waterfall', () => {
  it('REQ-245: a step sits on the run’s span in percent, with a sliver for an instant step', () => {
    const start = Date.parse(at(0));
    const end = Date.parse(at(10));
    expect(stepSpan({ started_at: at(2), finished_at: at(5) }, start, end)).toEqual({
      x: 20,
      width: 30,
    });
    expect(stepSpan({ started_at: at(4), finished_at: at(4) }, start, end)).toEqual({
      x: 40,
      width: 0.5,
    });
    // Unfinished: reaches the end of the span.
    expect(stepSpan({ started_at: at(6), finished_at: null }, start, end)).toEqual({
      x: 60,
      width: 40,
    });
    // Never outside the box, whatever the clock says.
    const late = stepSpan({ started_at: at(12), finished_at: at(13) }, start, end);
    expect(late.x + late.width).toBeLessThanOrEqual(100);
  });

  it('REQ-245: the span runs from the run’s start to its end, or to now while it runs', () => {
    const steps = [
      { started_at: at(1), finished_at: at(3) },
      { started_at: at(3), finished_at: null },
    ];
    const now = Date.parse(at(8));
    expect(timelineBounds(steps, at(0), null, now)).toEqual({
      start: Date.parse(at(0)),
      end: now,
    });
    expect(timelineBounds(steps, null, at(9), now)).toEqual({
      start: Date.parse(at(1)),
      end: Date.parse(at(9)),
    });
  });

  it('REQ-245: the step in the URL is a positive integer, and its link round-trips', () => {
    expect(parseStepSeq('3')).toBe(3);
    for (const bad of [undefined, '', '0', '-1', '1.5', 'x', '01', '1234567890']) {
      expect(parseStepSeq(bad)).toBeNull();
    }
    expect(runStepHref('run 1', 4)).toBe('#/runs/run%201?step=4');
    expect(runStepHref('run_1', null)).toBe('#/runs/run_1');
  });

  it('REQ-245: the window keeps the steps that overlap it, an unfinished one up to now', () => {
    const steps = [
      { started_at: at(0), finished_at: at(1) },
      { started_at: at(2), finished_at: at(4) },
      { started_at: at(6), finished_at: null },
    ];
    const now = Date.parse(at(9));
    expect(inWindow(steps, Date.parse(at(3)), Date.parse(at(7)), now)).toEqual([
      steps[1],
      steps[2],
    ]);
    expect(inWindow(steps, Date.parse(at(8)), Date.parse(at(9)), now)).toEqual([steps[2]]);
  });

  it('REQ-245: a JSON diff flattens three levels and marks what changed', () => {
    expect(flatten({ a: { b: { c: { d: 1 } } }, e: [1], f: {} })).toEqual({
      'a.b.c': { d: 1 },
      e: [1],
      f: {},
    });
    expect(flatten(3)).toEqual({ value: 3 });
    expect(jsonDiff({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 }, d: true })).toEqual([
      { field: 'a', before: 1, after: 1, changed: false },
      { field: 'b.c', before: 2, after: 3, changed: true },
      { field: 'd', before: undefined, after: true, changed: true },
    ]);
  });

  it('REQ-245: an attempt compares by what it did; model text is parsed when it is JSON', () => {
    expect(attemptView({ kind: 'http_call', status: 503, replayed: false })).toEqual({
      status: 503,
      error_code: null,
      replayed: false,
    });
    const call = {
      kind: 'ai_call' as const,
      call: 1 as const,
      prompt_version: 'p',
      model_requested: 'm',
      model_returned: 'm',
      messages: [],
      validation_errors: [],
      tokens: { prompt: 1, completion: 1 },
      finish_reason: 'stop',
    };
    expect(attemptView({ ...call, raw_text: '{"a":1}' })['output']).toEqual({ a: 1 });
    expect(attemptView({ ...call, raw_text: 'not json' })['output']).toBe('not json');
  });

  it('REQ-245: a running step that a faster server clock started after now still shows', () => {
    const now = Date.parse(at(5));
    const ahead = [{ started_at: at(7), finished_at: null }];
    const { start, end } = timelineBounds(ahead, at(0), null, now);
    expect(end).toBe(Date.parse(at(7)));
    expect(inWindow(ahead, start, end, now)).toEqual(ahead);
  });

  it('REQ-245: the timeline head marks round offsets from the run’s start, at most 7 of them', () => {
    const labels = (from: number, to: number) => timelineTicks(from, to).map((t) => t.label);
    expect(labels(0, 4_500)).toEqual(['0s', '1s', '2s', '3s', '4s']);
    expect(labels(0, 1_000)).toEqual(['0.0s', '0.2s', '0.4s', '0.6s', '0.8s', '1.0s']);
    expect(labels(0, 90_000)).toEqual(['0s', '15s', '30s', '45s', '60s', '75s', '90s']);
    expect(labels(0, 600_000)).toEqual(['0m', '2m', '4m', '6m', '8m', '10m']);
    expect(labels(0, 5 * 3_600_000)).toEqual(['0h', '1h', '2h', '3h', '4h', '5h']);
    // A zoomed window counts from the run's start, not the window's.
    expect(labels(12_000, 20_000)).toEqual(['12s', '14s', '16s', '18s', '20s']);
    const ticks = timelineTicks(0, 4_500);
    expect(ticks[0]?.x).toBe(0);
    expect(ticks.at(-1)?.x).toBeCloseTo((4_000 / 4_500) * 100);
    for (const [from, to] of [
      [0, 1],
      [0, 59_000],
      [3_000, 3_001],
      [0, 86_400_000 * 3],
    ] as const) {
      const n = timelineTicks(from, to).length;
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(7);
    }
  });
});
