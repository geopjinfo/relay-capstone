import { DomainError } from '../../../src/errors.js';
import { describe, expect, it } from 'vitest';
import {
  baseDelayMs,
  classifyHttpStatus,
  decideRetry,
  equalJitterMs,
  retryPolicy,
  stepCodeClass,
} from '../../../src/retry/retry-policy.js';
import type { StepResult } from '../../../src/types.js';

const policy = retryPolicy({ httpMaxRetries: 5, retryBaseMs: 2000, retryCapMs: 30000 });

function failed(
  code: Extract<StepResult, { kind: 'failed' }>['error']['code'],
  cls: 'transient' | 'permanent',
): Extract<StepResult, { kind: 'failed' }> {
  return { kind: 'failed', class: cls, error: { code, message: 'x' } };
}

describe('classifyHttpStatus', () => {
  it('REQ-054: 5xx, 408 and 429 are transient; every other status is permanent', () => {
    for (const s of [500, 502, 503, 504, 599, 408, 429])
      expect(classifyHttpStatus(s), String(s)).toBe('transient');
    for (const s of [400, 401, 403, 404, 409, 413, 422, 301, 600])
      expect(classifyHttpStatus(s), String(s)).toBe('permanent');
  });
});

describe('gateway budget and rate answers (REQ-417)', () => {
  it("REQ-417: a gateway's 402 budget refusal is permanent and its 429 rate limit is retried", () => {
    expect(classifyHttpStatus(402)).toBe('permanent');
    expect(classifyHttpStatus(429)).toBe('transient');
  });

  it('REQ-417: ai_budget_exceeded is never retried, whatever class it carries', () => {
    expect(decideRetry(failed('ai_budget_exceeded', 'transient'), 1, policy)).toEqual({
      kind: 'give_up',
    });
  });
});

describe('retry policy', () => {
  it('REQ-054: maxAttempts is HTTP_MAX_RETRIES + 1', () => {
    expect(policy.maxAttempts).toBe(6);
    expect(() => retryPolicy({ httpMaxRetries: -1, retryBaseMs: 1, retryCapMs: 1 })).toThrow();
    expect(() => retryPolicy({ httpMaxRetries: 1, retryBaseMs: 10, retryCapMs: 5 })).toThrow();
  });

  it('REQ-012: backs off exponentially from the base and stops at the cap', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map((a) => baseDelayMs(a, policy))).toEqual([
      2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });

  it('REQ-012: equal jitter keeps half the delay fixed (D-012)', () => {
    expect(equalJitterMs(8000, 0)).toBe(4000);
    expect(equalJitterMs(8000, 0.5)).toBe(6000);
    expect(equalJitterMs(8000, 0.999999)).toBe(7999);
    expect(() => equalJitterMs(8000, 1)).toThrow();
    expect(() => equalJitterMs(8000, -0.1)).toThrow();
  });

  it('REQ-012: the wait before the last attempt is about 45 s expected, 30 s at least (D-012)', () => {
    const bases = [1, 2, 3, 4, 5].map((a) => baseDelayMs(a, policy));
    const floor = bases.reduce((t, b) => t + equalJitterMs(b, 0), 0);
    const expected = bases.reduce((t, b) => t + equalJitterMs(b, 0.5), 0);
    expect(floor).toBe(30000);
    expect(expected).toBe(45000);
  });

  it('REQ-054: retries a transient failure while attempts are left, with the next attempt number', () => {
    const f = failed('upstream_http', 'transient');
    expect(decideRetry(f, 1, policy)).toEqual({ kind: 'retry', nextAttempt: 2, baseDelayMs: 2000 });
    expect(decideRetry(f, 5, policy)).toEqual({
      kind: 'retry',
      nextAttempt: 6,
      baseDelayMs: 30000,
    });
    expect(decideRetry(f, 6, policy)).toEqual({ kind: 'give_up' });
  });

  it('REQ-054: rejects an attempt number that is not a whole number from 1', () => {
    const f = failed('upstream_http', 'transient');
    for (const attempt of [0, -1, 2.5, Number.NaN])
      expect(() => decideRetry(f, attempt, policy), String(attempt)).toThrow(DomainError);
  });

  it('REQ-054: never retries a permanent failure, nor a code that is always permanent', () => {
    expect(decideRetry(failed('upstream_http', 'permanent'), 1, policy)).toEqual({
      kind: 'give_up',
    });
    for (const code of [
      'template_unresolved',
      'approval_required',
      'response_too_large',
      'ai_output_invalid',
      'max_steps_exceeded',
      'snapshot_mismatch',
    ] as const) {
      expect(decideRetry(failed(code, 'transient'), 1, policy), code).toEqual({ kind: 'give_up' });
    }
  });
});

describe('stepCodeClass', () => {
  it('REQ-386: names the class decideRetry gives a stored code, and null for an unknown one', () => {
    expect(stepCodeClass('code_error')).toBe('permanent');
    expect(stepCodeClass('upstream_timeout')).toBe('caller');
    expect(stepCodeClass('not_a_code')).toBeNull();
    // It agrees with decideRetry: a permanent code gives up even when the failure says transient.
    expect(decideRetry(failed('code_error', 'transient'), 1, policy)).toEqual({ kind: 'give_up' });
    expect(decideRetry(failed('upstream_timeout', 'transient'), 1, policy).kind).toBe('retry');
  });
});
