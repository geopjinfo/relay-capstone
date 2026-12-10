import { describe, expect, it } from 'vitest';
import { planHistory, rng, runId } from '../../../scripts/demo-history-plan.mjs';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 86_400_000;
const TEMPLATES = [
  { id: 'run_a', workflow_id: 'wf_a', status: 'succeeded', duration_ms: 1_000 },
  { id: 'run_b', workflow_id: 'wf_b', status: 'succeeded', duration_ms: 20_000 },
  { id: 'run_c', workflow_id: 'wf_a', status: 'failed', duration_ms: 500 },
];

describe('demo history plan', () => {
  it('REQ-652: spreads copies of finished runs over the days before now, oldest first', () => {
    const plan = planHistory({ templates: TEMPLATES, now: NOW, days: 30, count: 400 });
    expect(plan.length).toBeGreaterThan(390);
    for (const copy of plan) {
      const created = Date.parse(copy.created_at);
      expect(created).toBeGreaterThanOrEqual(NOW - 30 * DAY);
      expect(Date.parse(copy.started_at)).toBeGreaterThan(created);
      expect(Date.parse(copy.finished_at)).toBeLessThan(NOW);
      expect(['run_a', 'run_b', 'run_c']).toContain(copy.template);
      expect(copy.id).toMatch(
        /^run_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    }
    expect(plan.map((c) => c.created_at)).toEqual(plan.map((c) => c.created_at).sort());
    expect(new Set(plan.map((c) => c.id)).size).toBe(plan.length);
  });

  it('REQ-652: is the same for a seed, mostly successes, and never invents a status', () => {
    const a = planHistory({ templates: TEMPLATES, now: NOW, count: 300, seed: 7 });
    expect(planHistory({ templates: TEMPLATES, now: NOW, count: 300, seed: 7 })).toEqual(a);
    const failed = a.filter((c) => c.template === 'run_c').length;
    expect(failed).toBeGreaterThan(0);
    expect(failed / a.length).toBeLessThan(0.15);
    expect(planHistory({ templates: [], now: NOW })).toEqual([]);
    const onlyCancelled = [{ id: 'run_x', workflow_id: 'wf', status: 'running', duration_ms: 5 }];
    expect(planHistory({ templates: onlyCancelled, now: NOW })).toEqual([]);
  });

  it('REQ-652: draws run ids and numbers from the seeded generator', () => {
    const r = rng(1);
    const values = Array.from({ length: 50 }, r);
    for (const v of values) expect(v).toBeGreaterThanOrEqual(0);
    for (const v of values) expect(v).toBeLessThan(1);
    expect(runId(rng(3))).toBe(runId(rng(3)));
  });
});
