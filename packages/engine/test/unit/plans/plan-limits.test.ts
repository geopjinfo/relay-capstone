import { describe, expect, it } from 'vitest';
import {
  PLAN_LIMIT_KEYS,
  parsePlanLimits,
  planLimitsSchema,
  UNLIMITED_PLAN,
  UNLIMITED_PLAN_KEY,
} from '../../../src/plans/plan-limits.js';

describe('plan limits (REQ-750)', () => {
  it('REQ-750: the unlimited plan leaves every limit unset', () => {
    expect(UNLIMITED_PLAN.planKey).toBe(UNLIMITED_PLAN_KEY);
    for (const key of PLAN_LIMIT_KEYS) expect(UNLIMITED_PLAN.limits[key]).toBeNull();
  });

  it('REQ-750: a stored limits object with missing keys reads them as unlimited', () => {
    const limits = parsePlanLimits({ runs_per_month: 1000, members: 3 });
    expect(limits.runs_per_month).toBe(1000);
    expect(limits.members).toBe(3);
    expect(limits.ai_spend_micros_per_month).toBeNull();
    // The REQ-765 runtime limits and REQ-756 request limits are not counted limits, but they read
    // as unset the same way.
    expect(Object.keys(limits).sort()).toEqual(
      [
        ...PLAN_LIMIT_KEYS,
        'code_step_time_ms',
        'code_step_memory_bytes',
        'agent_turns',
        'extension_nodes',
        'requests_per_window',
        'api_key_requests_per_window',
      ].sort(),
    );
  });

  it('REQ-750: unknown keys, negatives, fractions and out-of-range retention are refused', () => {
    expect(planLimitsSchema.safeParse({ runs_per_mont: 5 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ members: -1 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ workflows: 1.5 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ retention_days: 0 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ retention_days: 3651 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ retention_days: 30 }).success).toBe(true);
    expect(() => parsePlanLimits('not an object')).toThrow();
  });

  it('REQ-750: zero is a real limit and an explicit null is no limit', () => {
    expect(parsePlanLimits({ queued_jobs: 0 }).queued_jobs).toBe(0);
    expect(parsePlanLimits({ queued_jobs: null }).queued_jobs).toBeNull();
  });

  it('REQ-765: a plan may cap a code step and list the extension nodes its org runs', () => {
    const limits = parsePlanLimits({
      code_step_time_ms: 500,
      code_step_memory_bytes: 16_777_216,
      extension_nodes: ['code', 'send_email'],
    });
    expect(limits.extension_nodes).toEqual(['code', 'send_email']);
    expect(planLimitsSchema.safeParse({ code_step_time_ms: 60_001 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ code_step_memory_bytes: 1024 }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ extension_nodes: ['Code'] }).success).toBe(false);
    expect(parsePlanLimits({ extension_nodes: [] }).extension_nodes).toEqual([]);
  });

  it("REQ-754: the operator's AI key is off unless a plan grants it, and only a boolean grants it", () => {
    expect(UNLIMITED_PLAN.limits.operator_ai_key).toBeUndefined();
    expect(parsePlanLimits({ operator_ai_key: true }).operator_ai_key).toBe(true);
    expect(parsePlanLimits({ operator_ai_key: false }).operator_ai_key).toBe(false);
    expect(planLimitsSchema.safeParse({ operator_ai_key: 'yes' }).success).toBe(false);
    expect(planLimitsSchema.safeParse({ operator_ai_key: 1 }).success).toBe(false);
    // A flag, not a counted limit: enforcement points never read it as one.
    expect(PLAN_LIMIT_KEYS).not.toContain('operator_ai_key');
  });

  it('REQ-756: a request limit of 0 is refused, since it would lock the org or its keys out', () => {
    for (const key of ['requests_per_window', 'api_key_requests_per_window']) {
      expect(planLimitsSchema.safeParse({ [key]: 0 }).success).toBe(false);
      expect(planLimitsSchema.safeParse({ [key]: 1_000_001 }).success).toBe(false);
      expect(planLimitsSchema.safeParse({ [key]: 1 }).success).toBe(true);
      expect(planLimitsSchema.safeParse({ [key]: 1_000_000 }).success).toBe(true);
    }
  });
});
