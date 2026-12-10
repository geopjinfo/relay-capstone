import { describe, expect, it } from 'vitest';
import type { AiCallRecord, StepResult } from '@relay/engine';
import { ledgerCalls, providerCostMicros, usdToMicros } from '../../src/services/cost-calls.js';

function aiCall(over: Partial<AiCallRecord> = {}): AiCallRecord {
  return {
    kind: 'ai_call',
    call: 1,
    promptVersion: 'v1',
    modelRequested: 'alpha-small',
    modelReturned: 'alpha-small',
    messages: [],
    rawText: '{}',
    validationErrors: [],
    tokens: { prompt: 10, completion: 5 },
    finishReason: 'stop',
    ...over,
  };
}

const step = { stepSeq: 3, nodeId: 'classify' };

describe('cost calls', () => {
  it('REQ-281: dollars become micro-dollars, rounded up past the sixth place', () => {
    expect(usdToMicros('0')).toBe(0n);
    expect(usdToMicros('1.5')).toBe(1_500_000n);
    expect(usdToMicros('0.000001')).toBe(1n);
    expect(usdToMicros('0.0000001')).toBe(1n);
    expect(usdToMicros('0.000001000000')).toBe(1n);
    expect(usdToMicros('0.000123456789')).toBe(124n);
    expect(usdToMicros('9999.999999999999')).toBe(10_000_000_000n);
  });

  it("REQ-281: a cost that isn't a plain decimal under $10,000 is not trusted", () => {
    for (const bad of ['', '-1', '1e-7', '10000', '0.0000000000001', ' 1', '1.', '.5', 'NaN']) {
      expect(usdToMicros(bad), bad).toBeNull();
    }
  });

  it("REQ-281: the gateway's charge wins over the body's usage.cost, and a bad one falls through", () => {
    // A cache hit: the gateway charged nothing, and the stored body still says what the first call cost.
    expect(
      providerCostMicros({
        usage_cost_usd: '0.002',
        'x-prism-cost-usd': '0.000000',
        'x-prism-cache': 'hit',
      }),
    ).toBe(0n);
    expect(providerCostMicros({ usage_cost_usd: '0.002' })).toBe(2_000n);
    expect(providerCostMicros({ usage_cost_usd: '0.000010', 'x-prism-cost-usd': '-3' })).toBe(10n);
    expect(providerCostMicros({ 'x-prism-cache': 'hit' })).toBeNull();
    expect(providerCostMicros(undefined)).toBeNull();
  });

  it('REQ-281: only model calls become ledger rows, numbered by call, on the attempt given', () => {
    const result: StepResult = {
      kind: 'succeeded',
      output: {},
      next: null,
      attempts: [
        { kind: 'input_guard', policy: 'record', flagged: false, score: 0, rules: [] },
        aiCall({ call: 1, meta: { usage_cost_usd: '0.00001' } }),
        aiCall({
          call: 2,
          modelReturned: 'alpha-small-2026',
          tokens: { prompt: 20, completion: 7 },
        }),
      ],
    };
    expect(ledgerCalls(step, 2, result)).toEqual([
      {
        stepSeq: 3,
        attempt: 2,
        callNo: 1,
        nodeId: 'classify',
        modelRequested: 'alpha-small',
        modelReturned: 'alpha-small',
        promptTokens: 10,
        completionTokens: 5,
        providerCostMicros: 10n,
      },
      {
        stepSeq: 3,
        attempt: 2,
        callNo: 2,
        nodeId: 'classify',
        modelRequested: 'alpha-small',
        modelReturned: 'alpha-small-2026',
        promptTokens: 20,
        completionTokens: 7,
        providerCostMicros: null,
      },
    ]);
  });

  it('REQ-422: a call the gateway answered from its exact-match cache is booked as a cache hit', () => {
    const result: StepResult = {
      kind: 'succeeded',
      output: {},
      next: null,
      attempts: [
        aiCall({ call: 1, meta: { 'x-prism-cache': 'hit', 'x-prism-cost-usd': '0.000000' } }),
        aiCall({ call: 2, meta: { 'x-prism-cache': 'miss' } }),
      ],
    };
    expect(ledgerCalls(step, 1, result).map((c) => [c.callNo, c.cacheHit])).toEqual([
      [1, true],
      [2, undefined],
    ]);
  });

  it('REQ-281: a failed step still books its calls, and a step with none books nothing', () => {
    const failed: StepResult = {
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_output_invalid', message: 'x' },
      attempts: [aiCall()],
    };
    expect(ledgerCalls(step, 1, failed)).toHaveLength(1);
    expect(ledgerCalls(step, 1, { kind: 'wait_until', delayMs: 10 })).toEqual([]);
    expect(
      ledgerCalls(step, 1, {
        kind: 'failed',
        class: 'transient',
        error: { code: 'upstream_timeout', message: 'x' },
      }),
    ).toEqual([]);
  });

  it("REQ-281: a provider's model name can't break the row: empty falls back, long is cut", () => {
    const [empty] = ledgerCalls(step, 1, {
      kind: 'succeeded',
      output: {},
      next: null,
      attempts: [aiCall({ modelReturned: '' })],
    });
    expect(empty?.modelReturned).toBe('alpha-small');
    const [long] = ledgerCalls(step, 1, {
      kind: 'succeeded',
      output: {},
      next: null,
      attempts: [aiCall({ modelReturned: '😀'.repeat(300) })],
    });
    expect(Array.from(long?.modelReturned ?? '')).toHaveLength(200);
  });

  it("REQ-754: calls on the operator's key are booked as such; any other call carries no mark", () => {
    const result: StepResult = {
      kind: 'succeeded',
      output: {},
      next: null,
      attempts: [aiCall({ call: 1 }), aiCall({ call: 2 })],
    };
    expect(ledgerCalls(step, 1, result, true).map((c) => [c.callNo, c.operatorKey])).toEqual([
      [1, true],
      [2, true],
    ]);
    expect(ledgerCalls(step, 1, result).some((c) => 'operatorKey' in c)).toBe(false);
  });
});
