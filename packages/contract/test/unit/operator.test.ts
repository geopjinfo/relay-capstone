import { describe, expect, it } from 'vitest';
import { PLAN_LIMIT_KEYS, planLimitsSchema, REQUEST_LIMIT_KEYS } from '@relay/engine';
import {
  OperatorLimitsOverride,
  OperatorLimitsRequest,
  OperatorOverride,
  OperatorRequestLimitsOverride,
  OperatorSuspendRequest,
} from '../../src/index.js';

describe('operator contract (REQ-780)', () => {
  it('REQ-780: the limits override takes exactly the plan limit keys, each a count or null', () => {
    expect(Object.keys(OperatorLimitsOverride.shape).sort()).toEqual([...PLAN_LIMIT_KEYS].sort());
    expect(OperatorLimitsRequest.parse({ limits: { runs_per_month: 10, members: null } })).toEqual({
      limits: { runs_per_month: 10, members: null },
    });
    expect(OperatorLimitsRequest.parse({ limits: null })).toEqual({ limits: null });
    for (const bad of [{ runs: 1 }, { members: -1 }, { workflows: 1.5 }, { retention_days: 0 }]) {
      expect(OperatorLimitsRequest.safeParse({ limits: bad }).success).toBe(false);
    }
  });

  it("REQ-780: the override also takes the REQ-756 request limits, checked as the plan's schema checks them", () => {
    expect(Object.keys(OperatorRequestLimitsOverride.shape).sort()).toEqual(
      [...REQUEST_LIMIT_KEYS].sort(),
    );
    expect(Object.keys(OperatorOverride.shape).sort()).toEqual(
      [...PLAN_LIMIT_KEYS, ...REQUEST_LIMIT_KEYS].sort(),
    );
    for (const key of REQUEST_LIMIT_KEYS) {
      for (const value of [null, 0, 1, 1_000_000, 1_000_001, 1.5, -1, '5', true]) {
        expect(
          OperatorLimitsRequest.safeParse({ limits: { [key]: value } }).success,
          `${key}=${String(value)}`,
        ).toBe(planLimitsSchema.shape[key].safeParse(value).success);
      }
    }
    expect(
      OperatorLimitsRequest.parse({ limits: { requests_per_window: 300, workflows: 5 } }),
    ).toEqual({ limits: { requests_per_window: 300, workflows: 5 } });
  });

  it('REQ-780: a suspension needs a reason of 1 to 500 characters', () => {
    expect(OperatorSuspendRequest.parse({ reason: '  abuse  ' })).toEqual({ reason: 'abuse' });
    expect(OperatorSuspendRequest.safeParse({ reason: '  ' }).success).toBe(false);
    expect(OperatorSuspendRequest.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
  });
});
