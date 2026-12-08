import { describe, expect, it } from 'vitest';
import {
  RETRY_POLICY_MAX_ATTEMPTS,
  RETRY_POLICY_MAX_BASE_MS,
  RETRY_POLICY_MAX_CAP_MS,
  RETRY_POLICY_MIN_BASE_MS,
  RetryableCode,
} from '@relay/contract';
import { NODE_RETRY_BOUNDS, RETRYABLE_STEP_CODES } from '@relay/engine';

describe('retry policy bounds (REQ-584)', () => {
  it('REQ-584: the wire schema and the engine hold the same bounds and codes', () => {
    expect(NODE_RETRY_BOUNDS).toEqual({
      maxAttempts: { min: 1, max: RETRY_POLICY_MAX_ATTEMPTS },
      baseMs: { min: RETRY_POLICY_MIN_BASE_MS, max: RETRY_POLICY_MAX_BASE_MS },
      capMs: { max: RETRY_POLICY_MAX_CAP_MS },
    });
    expect([...RETRYABLE_STEP_CODES]).toEqual([...RetryableCode.options]);
  });
});
