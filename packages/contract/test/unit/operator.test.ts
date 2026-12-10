import { describe, expect, it } from 'vitest';
import { PLAN_LIMIT_KEYS } from '@relay/engine';
import {
  OperatorLimitsOverride,
  OperatorLimitsRequest,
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

  it('REQ-780: a suspension needs a reason of 1 to 500 characters', () => {
    expect(OperatorSuspendRequest.parse({ reason: '  abuse  ' })).toEqual({ reason: 'abuse' });
    expect(OperatorSuspendRequest.safeParse({ reason: '  ' }).success).toBe(false);
    expect(OperatorSuspendRequest.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
  });
});
