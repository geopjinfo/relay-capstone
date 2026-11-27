import { DomainError } from '../../../src/errors.js';
import { describe, expect, it } from 'vitest';
import {
  maxReclaimsError,
  reclaimBackoffMs,
  reclaimCapExceeded,
} from '../../../src/reclaim/reclaim-cap.js';
import { retryPolicy } from '../../../src/retry/retry-policy.js';

const policy = retryPolicy({ httpMaxRetries: 5, retryBaseMs: 2000, retryCapMs: 30000 });

describe('reclaim cap', () => {
  it('REQ-058: a run is over the cap only once reclaim_count passes MAX_RECLAIMS', () => {
    expect(reclaimCapExceeded(0, 10)).toBe(false);
    expect(reclaimCapExceeded(10, 10)).toBe(false);
    expect(reclaimCapExceeded(11, 10)).toBe(true);
  });

  it('REQ-058: refuses a count or cap that is not a whole number in range', () => {
    expect(() => reclaimCapExceeded(-1, 10)).toThrow(DomainError);
    expect(() => reclaimCapExceeded(1.5, 10)).toThrow(DomainError);
    expect(() => reclaimCapExceeded(1, 0)).toThrow(DomainError);
  });

  it('REQ-072: the error names the cap and ends with the last runner error when there is one', () => {
    expect(maxReclaimsError(10, 'internal_error: boom')).toEqual({
      code: 'max_reclaims_exceeded',
      message: 'Run was reclaimed more than 10 times; last error: internal_error: boom',
    });
    expect(maxReclaimsError(10, null)).toEqual({
      code: 'max_reclaims_exceeded',
      message: 'Run was reclaimed more than 10 times',
    });
  });

  it('REQ-072: a poison release backs off on reclaim_count like a step retry, capped', () => {
    expect([1, 2, 3, 4, 5, 6, 40].map((n) => reclaimBackoffMs(n, policy))).toEqual([
      2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });
});
