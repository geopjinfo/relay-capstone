import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../src/errors.js';
import {
  catalogPlan,
  PLAN_CATALOG,
  SELF_SERVE_PLAN_KEYS,
  TRIAL_LIMITS_OVERRIDE,
  TRIAL_PLAN_KEY,
  trialOrgLimits,
} from '../../../src/plans/plan-catalog.js';
import {
  PLAN_LIMIT_KEYS,
  planLimitsSchema,
  UNLIMITED_PLAN,
} from '../../../src/plans/plan-limits.js';

describe('plan catalog (REQ-770)', () => {
  it('REQ-770: the catalog offers free, team and contact, each a valid REQ-750 limits object', () => {
    expect(PLAN_CATALOG.map((p) => p.key)).toEqual(['free', 'team', 'contact']);
    for (const p of PLAN_CATALOG) expect(planLimitsSchema.parse(p.limits)).toEqual(p.limits);
  });

  it('REQ-770: free is the smallest and team allows strictly more of every set limit', () => {
    const free = catalogPlan('free');
    const team = catalogPlan('team');
    for (const key of PLAN_LIMIT_KEYS) {
      const value = free.limits[key];
      const teamValue = team.limits[key];
      if (value === null) expect(teamValue).toBeNull();
      else expect(teamValue === null || teamValue > value).toBe(true);
    }
  });

  it('REQ-770: only free and team are self-serve; contact is set by the operator', () => {
    expect(SELF_SERVE_PLAN_KEYS).toEqual(['free', 'team']);
    expect(PLAN_CATALOG.find((p) => p.key === 'contact')?.selfServe).toBe(false);
  });

  it('REQ-770: an unknown key is refused and unlimited is not a catalog plan', () => {
    for (const key of ['gold', UNLIMITED_PLAN.planKey]) {
      let thrown: unknown;
      try {
        catalogPlan(key);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DomainError);
      expect(thrown).toMatchObject({ code: 'invalid_argument' });
    }
  });

  it('REQ-770: no plan sets AI spend, and the catalog cannot be changed through a returned plan', () => {
    for (const p of PLAN_CATALOG) expect(p.limits.ai_spend_micros_per_month).toBeNull();
    const free = catalogPlan('free');
    free.limits.runs_per_month = 1e9;
    expect(catalogPlan('free').limits.runs_per_month).toBe(1_000);
    expect(Object.isFrozen(PLAN_CATALOG[0]?.limits)).toBe(true);
  });

  it('REQ-756: free and team set an org request limit and a per-key default; contact leaves both to the operator', () => {
    const free = catalogPlan('free').limits;
    const team = catalogPlan('team').limits;
    expect([free.requests_per_window, free.api_key_requests_per_window]).toEqual([1_200, 300]);
    expect([team.requests_per_window, team.api_key_requests_per_window]).toEqual([6_000, 600]);
    const contact = catalogPlan('contact').limits;
    expect([contact.requests_per_window, contact.api_key_requests_per_window]).toEqual([
      null,
      null,
    ]);
  });

  it('REQ-719: the trial org is free with an override no looser than free on any key free sets', () => {
    expect(TRIAL_PLAN_KEY).toBe('free');
    // Strict: no key outside the plan schema. The parse also fills the non-count keys' defaults.
    expect(planLimitsSchema.partial().strict().parse(TRIAL_LIMITS_OVERRIDE)).toMatchObject(
      TRIAL_LIMITS_OVERRIDE,
    );
    const free = catalogPlan('free').limits;
    const trial = trialOrgLimits();
    for (const key of PLAN_LIMIT_KEYS) {
      const cap = free[key];
      const value = trial[key];
      if (cap !== null) expect(value !== null && value <= cap, key).toBe(true);
    }
    expect(Object.isFrozen(TRIAL_LIMITS_OVERRIDE)).toBe(true);
  });
});
