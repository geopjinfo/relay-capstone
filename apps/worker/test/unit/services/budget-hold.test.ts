import { describe, expect, it } from 'vitest';
import {
  attemptHold,
  budgetExceeded,
  planLimitReached,
  usd,
} from '../../../src/services/budget-hold.js';

const SETTINGS = { model: 'gpt-6-luna', maxTokens: 1_000, timeoutMs: 30_000 };

describe('AI budget holds (REQ-417)', () => {
  it('REQ-417: holds both calls of an attempt, the repair resending the prompt and a full reply', () => {
    const input = { prompt: 'x'.repeat(2_999), output_schema: { type: 'object' } };
    const req = attemptHold(input, SETTINGS, 20_000, { stepSeq: 3, attempt: 2, routed: false });
    // First call: (2999 + 17 + 1000) chars / 3 = 1339 tokens. Repair: 1339 + 1000 + the 20
    // errors at (17 + 200) chars each, 4340 / 3 = 1447.
    expect(req).toEqual({
      stepSeq: 3,
      attempt: 2,
      model: 'gpt-6-luna',
      routed: false,
      promptTokens: 1_339 + 3_786,
      completionTokens: 2_000,
      ttlMs: 80_000,
    });
  });

  it('REQ-416, REQ-417: a routed attempt asks to be priced as routed, with the same tokens', () => {
    const input = { prompt: 'x'.repeat(2_999), output_schema: { type: 'object' } };
    const own = attemptHold(input, SETTINGS, 20_000, { stepSeq: 3, attempt: 2, routed: false });
    const routed = attemptHold(input, SETTINGS, 20_000, { stepSeq: 3, attempt: 2, routed: true });
    expect(routed).toEqual({ ...own, routed: true });
  });

  it('REQ-417: a larger schema holds more for the repair, whose errors can quote it', () => {
    const at = { stepSeq: 1, attempt: 1, routed: false };
    const plain = attemptHold({ prompt: 'a', output_schema: {} }, SETTINGS, 1, at);
    const wide = attemptHold(
      { prompt: 'a', output_schema: { enum: ['x'.repeat(2_000)] } },
      SETTINGS,
      1,
      at,
    );
    // 20 errors each quoting the 2 KB enum: over 13,000 tokens more than an empty schema.
    expect(wide.promptTokens - plain.promptTokens).toBeGreaterThan(13_000);
  });

  it('REQ-417: a longer prompt or a larger reply limit holds more', () => {
    const at = { stepSeq: 1, attempt: 1, routed: false };
    const small = attemptHold({ prompt: 'a' }, SETTINGS, 1, at);
    const long = attemptHold({ prompt: 'a'.repeat(9_000) }, SETTINGS, 1, at);
    const wide = attemptHold({ prompt: 'a' }, { ...SETTINGS, maxTokens: 4_000 }, 1, at);
    expect(long.promptTokens).toBeGreaterThan(small.promptTokens);
    expect(wide.completionTokens).toBe(8_000);
  });

  it('REQ-417: amounts are shown as dollars to the micro-dollar, past 2^53 without rounding', () => {
    expect(usd('0')).toBe('$0.000000');
    expect(usd('1234567')).toBe('$1.234567');
    expect(usd('9007199254740993')).toBe('$9007199254.740993');
  });

  it('REQ-417: the refusal is permanent and names the budget, its spend, holds and the step cost', () => {
    const result = budgetExceeded({
      scope: 'workflow',
      workflowId: 'wf_triage',
      limitMicros: '5000000',
      spentMicros: '4900000',
      heldMicros: '50000',
      holdMicros: '75000',
    });
    expect(result).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'ai_budget_exceeded',
        message:
          'the monthly AI budget of workflow wf_triage is $5.000000: $4.900000 spent and $0.050000 held by steps running now leave $0.050000, and this step can cost up to $0.075000',
      },
    });
    const over = budgetExceeded({
      scope: 'run',
      workflowId: '',
      limitMicros: '100',
      spentMicros: '150',
      heldMicros: '0',
      holdMicros: '1',
    });
    expect(over.kind === 'failed' && over.error.message).toContain('the AI cap on each run');
    expect(over.kind === 'failed' && over.error.message).toContain('leave $0.000000');
  });

  it("REQ-752: the plan refusal is permanent and names the plan's limit, its spend, holds and the step cost", () => {
    const result = planLimitReached({
      limitMicros: '10000000',
      spentMicros: '9990000',
      heldMicros: '20000',
      holdMicros: '30000',
    });
    expect(result).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'plan_limit_reached',
        message:
          "the org's plan allows $10.000000 of AI spend a month (plan.limits.ai_spend_micros_per_month): $9.990000 spent and $0.020000 held by steps running now leave $0.000000, and this step can cost up to $0.030000; the limit resets with the next UTC month, or move to a larger plan",
      },
    });
  });
});
