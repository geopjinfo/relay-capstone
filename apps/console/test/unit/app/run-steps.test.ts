import type { RunSummary } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { stepCountsOf } from '../../../src/app/run-steps.js';

const base: RunSummary = {
  run_id: 'run_1',
  workflow_id: 'wf_a',
  workflow_name: 'A',
  status: 'succeeded',
  trigger_type: 'manual',
  error: null,
  created_at: '2026-12-10T10:00:00.000Z',
  started_at: '2026-12-10T10:00:00.000Z',
  finished_at: '2026-12-10T10:00:01.000Z',
  duration_ms: 1000,
};
// A production row: the graded type plus the field, as the api sends it.
const row = (steps: unknown): RunSummary => Object.assign({ ...base }, { steps });

describe('run row step counts (REQ-227)', () => {
  it('REQ-227: a production row’s counts read as they are', () => {
    expect(stepCountsOf(row({ total: 3, succeeded: 2 }))).toEqual({ total: 3, succeeded: 2 });
    expect(stepCountsOf(row({ total: 0, succeeded: 0 }))).toEqual({ total: 0, succeeded: 0 });
  });

  it('REQ-227: a graded row or a malformed value reads as no counts', () => {
    expect(stepCountsOf(base)).toBeNull();
    for (const bad of [
      null,
      'x',
      { total: 3 },
      { total: 2, succeeded: 3 },
      { total: -1, succeeded: 0 },
      { total: 1.5, succeeded: 1 },
      { total: '3', succeeded: 1 },
    ])
      expect(stepCountsOf(row(bad)), JSON.stringify(bad)).toBeNull();
  });
});
