import { describe, expect, it } from 'vitest';
import { runCondition } from '../../../src/executors/condition.js';
import { MAX_DELAY_SECONDS, resumeDelay, runDelay } from '../../../src/executors/delay.js';
import { plannedNode } from '../../support/plan.js';

function cond(
  left: string,
  op: string,
  right: string,
  body: unknown = {},
): ReturnType<typeof runCondition> {
  return runCondition(
    plannedNode(
      {
        type: 'condition',
        params: { left, op, right },
        next: undefined,
        on_true: 'yes',
        on_false: 'no',
      },
      body,
    ),
  );
}

describe('condition', () => {
  it('REQ-010: routes to on_true or on_false and outputs {result}', () => {
    expect(cond('a', 'equals', 'a')).toEqual({
      kind: 'succeeded',
      output: { result: true },
      next: 'yes',
    });
    expect(cond('a', 'equals', 'b')).toEqual({
      kind: 'succeeded',
      output: { result: false },
      next: 'no',
    });
    expect(cond('a', 'not_equals', 'b')).toMatchObject({ next: 'yes' });
    expect(cond('refund_request', 'contains', 'refund')).toMatchObject({ next: 'yes' });
  });

  it('REQ-010: accepts an exponent as long as the number is finite', () => {
    expect(cond('1e3', 'greater_than', '999')).toMatchObject({ output: { result: true } });
  });

  it('REQ-010: compares numerically for greater_than and less_than, as wf_expense_approval needs', () => {
    expect(
      cond('{{trigger.body.amount_usd}}', 'greater_than', '100', { amount_usd: 250 }),
    ).toMatchObject({ next: 'yes' });
    expect(
      cond('{{trigger.body.amount_usd}}', 'greater_than', '100', { amount_usd: 40 }),
    ).toMatchObject({ next: 'no' });
    expect(cond('9', 'less_than', '10')).toMatchObject({ next: 'yes' });
    expect(cond('-1.5', 'less_than', '1e1')).toMatchObject({ next: 'yes' });
  });

  it('REQ-010: fails the step when a numeric comparison gets something that is not a number', () => {
    for (const [l, r] of [
      ['abc', '1'],
      ['', '1'],
      ['0x1f', '1'],
      ['1', ' '],
      ['1e400', '1'],
    ]) {
      expect(cond(l ?? '', 'greater_than', r ?? '')).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_comparison' },
      });
    }
  });

  it('REQ-010: a null branch ends the run', () => {
    const step = plannedNode({
      type: 'condition',
      params: { left: '1', op: 'equals', right: '1' },
      next: undefined,
      on_true: null,
      on_false: null,
    });
    expect(runCondition(step)).toEqual({ kind: 'succeeded', output: { result: true }, next: null });
  });
});

describe('delay', () => {
  it('REQ-010: returns a duration and never sleeps; resume succeeds with {}', () => {
    const step = plannedNode({ type: 'delay', params: { seconds: 20 }, next: 'after' });
    expect(runDelay(step)).toEqual({ kind: 'wait_until', delayMs: 20000 });
    expect(resumeDelay(step)).toEqual({ kind: 'succeeded', output: {}, next: 'after' });
    expect(runDelay(plannedNode({ type: 'delay', params: { seconds: 0.25 } }))).toEqual({
      kind: 'wait_until',
      delayMs: 250,
    });
  });

  it('REQ-209b: a delay above 30 days, negative or not a number fails the step instead of parking it', () => {
    expect(
      runDelay(plannedNode({ type: 'delay', params: { seconds: MAX_DELAY_SECONDS } })),
    ).toEqual({
      kind: 'wait_until',
      delayMs: MAX_DELAY_SECONDS * 1000,
    });
    for (const seconds of [MAX_DELAY_SECONDS + 1, 1e20, -1, Number.NaN, Infinity]) {
      expect(runDelay(plannedNode({ type: 'delay', params: { seconds } }))).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_request' },
      });
    }
  });
});
