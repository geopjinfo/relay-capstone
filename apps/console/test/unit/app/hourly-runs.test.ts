import type { WorkflowStatsRow } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { hourlyOf } from '../../../src/app/hourly-runs.js';

const base: WorkflowStatsRow = {
  workflow_id: 'wf_a',
  runs: {
    total: 3,
    by_status: {
      queued: 0,
      running: 0,
      waiting_approval: 0,
      succeeded: 2,
      failed: 1,
      cancelled: 0,
    },
  },
  success_rate: 2 / 3,
  duration_ms: { p50: 10, p95: 20 },
  last_run_at: '2026-12-10T10:00:00.000Z',
};
const row = (hourly: unknown): WorkflowStatsRow => Object.assign({ ...base }, { hourly });

describe('workflow stats runs per hour (REQ-250)', () => {
  it('REQ-250: a row’s hours read as they are', () => {
    expect(hourlyOf(row({ total: [1, 0, 2], failed: [0, 0, 1] }))).toEqual({
      total: [1, 0, 2],
      failed: [0, 0, 1],
    });
  });

  it('REQ-250: no field, or a malformed one, reads as no hours', () => {
    expect(hourlyOf(base)).toBeNull();
    for (const bad of [
      null,
      [],
      { total: [1] },
      { total: [], failed: [] },
      { total: [1, 2], failed: [0] },
      { total: [1], failed: [2] },
      { total: [-1], failed: [0] },
      { total: ['1'], failed: [0] },
    ])
      expect(hourlyOf(row(bad)), JSON.stringify(bad)).toBeNull();
  });
});
