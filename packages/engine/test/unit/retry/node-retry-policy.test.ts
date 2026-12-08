import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../src/errors.js';
import {
  decideRetry,
  NODE_RETRY_BOUNDS,
  nodeRetryPolicy,
  nodeRetryPolicyProblems,
  RETRYABLE_STEP_CODES,
  retryPolicy,
} from '../../../src/retry/retry-policy.js';
import type { StepErrorCode, StepResult } from '../../../src/types.js';

const failed = (
  code: StepErrorCode,
  cls: 'transient' | 'permanent' = 'transient',
): Extract<StepResult, { kind: 'failed' }> => ({
  kind: 'failed',
  class: cls,
  error: { code, message: 'x' },
});

const v1 = retryPolicy({ httpMaxRetries: 5, retryBaseMs: 2000, retryCapMs: 30000 });
const valid = {
  maxAttempts: 3,
  baseMs: 500,
  capMs: 4000,
  retryOn: ['upstream_timeout', 'upstream_http'] as const,
};

describe('node retry policy (REQ-584)', () => {
  it('REQ-584: a policy can list only the codes whose class the failure decides', () => {
    expect(RETRYABLE_STEP_CODES).toEqual([
      'connection_token_failed',
      'secret_unavailable',
      'upstream_http',
      'upstream_network',
      'upstream_timeout',
    ]);
  });

  it('REQ-584: a policy inside the bounds builds a retry policy that keeps its codes', () => {
    expect(nodeRetryPolicyProblems(valid)).toEqual([]);
    expect(nodeRetryPolicy(valid)).toEqual({
      maxAttempts: 3,
      baseMs: 500,
      capMs: 4000,
      retryOn: ['upstream_timeout', 'upstream_http'],
    });
  });

  it('REQ-584: attempts, backoff and codes outside the fixed bounds are refused by name', () => {
    const { maxAttempts, baseMs, capMs } = NODE_RETRY_BOUNDS;
    expect(nodeRetryPolicyProblems({ ...valid, maxAttempts: maxAttempts.max + 1 })).toEqual([
      `max_attempts must be an integer from ${String(maxAttempts.min)} to ${String(maxAttempts.max)}`,
    ]);
    expect(nodeRetryPolicyProblems({ ...valid, maxAttempts: 0 })).toHaveLength(1);
    expect(nodeRetryPolicyProblems({ ...valid, maxAttempts: 2.5 })).toHaveLength(1);
    expect(nodeRetryPolicyProblems({ ...valid, baseMs: baseMs.min - 1 })).toEqual([
      `base_ms must be an integer from ${String(baseMs.min)} to ${String(baseMs.max)}`,
    ]);
    expect(nodeRetryPolicyProblems({ ...valid, capMs: capMs.max + 1 })).toEqual([
      `cap_ms must be an integer from base_ms to ${String(capMs.max)}`,
    ]);
    expect(nodeRetryPolicyProblems({ ...valid, capMs: valid.baseMs - 1 })).toHaveLength(1);
    expect(nodeRetryPolicyProblems({ ...valid, retryOn: ['ai_output_invalid'] })).toEqual([
      'retry_on can only list connection_token_failed, secret_unavailable, upstream_http, upstream_network and upstream_timeout; ai_output_invalid is never retried',
    ]);
    expect(
      nodeRetryPolicyProblems({ ...valid, retryOn: ['upstream_http', 'upstream_http'] }),
    ).toEqual(['retry_on lists upstream_http twice']);
    expect(() => nodeRetryPolicy({ ...valid, maxAttempts: 99 })).toThrow(DomainError);
  });

  it('REQ-584: a policy retries a listed code up to its own attempts with its own backoff', () => {
    const p = nodeRetryPolicy(valid);
    expect(decideRetry(failed('upstream_timeout'), 1, p)).toEqual({
      kind: 'retry',
      nextAttempt: 2,
      baseDelayMs: 500,
    });
    expect(decideRetry(failed('upstream_timeout'), 2, p)).toEqual({
      kind: 'retry',
      nextAttempt: 3,
      baseDelayMs: 1000,
    });
    expect(decideRetry(failed('upstream_timeout'), 3, p)).toEqual({ kind: 'give_up' });
  });

  it('REQ-584: a code the policy leaves out is not retried, though v1 would retry it', () => {
    const p = nodeRetryPolicy(valid);
    expect(decideRetry(failed('upstream_network'), 1, v1).kind).toBe('retry');
    expect(decideRetry(failed('upstream_network'), 1, p)).toEqual({ kind: 'give_up' });
  });

  it('REQ-584: an empty retry_on never retries', () => {
    const p = nodeRetryPolicy({ ...valid, retryOn: [] });
    expect(decideRetry(failed('upstream_timeout'), 1, p)).toEqual({ kind: 'give_up' });
  });

  it('REQ-584: listing a code never retries a permanent failure, whatever the policy says', () => {
    const p = nodeRetryPolicy(valid);
    expect(decideRetry(failed('upstream_http', 'permanent'), 1, p)).toEqual({ kind: 'give_up' });
  });

  it('REQ-584: the v1 rule, with no retry_on, still retries every transient code', () => {
    expect(decideRetry(failed('upstream_network'), 1, v1).kind).toBe('retry');
    expect(decideRetry(failed('secret_unavailable'), 1, v1).kind).toBe('retry');
  });
});
