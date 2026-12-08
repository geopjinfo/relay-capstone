import { describe, expect, it } from 'vitest';
import type { RunSummary } from '@relay/contract';
import { retryLabel, retryOf } from '../../../src/app/run-retry.js';

const ROW: RunSummary = {
  run_id: 'run_1',
  workflow_id: 'wf_a',
  workflow_name: 'A',
  status: 'running',
  trigger_type: 'manual',
  error: null,
  created_at: '2026-12-08T13:00:00.000Z',
  started_at: '2026-12-08T13:00:01.000Z',
  finished_at: null,
  duration_ms: null,
};
const RETRY = {
  node_id: 'call',
  step_seq: 2,
  failed_attempts: 2,
  next_attempt_at: '2026-12-08T14:02:00.000Z',
};

describe('a run row’s open retry (REQ-369)', () => {
  it('REQ-369: a production row’s retry is read, and a graded row or a broken one reads as none', () => {
    expect(retryOf({ ...ROW, ...{ retry: RETRY } })).toEqual(RETRY);
    expect(retryOf(ROW)).toBeNull();
    expect(retryOf({ ...ROW, ...{ retry: null } })).toBeNull();
    expect(retryOf({ ...ROW, ...{ retry: { ...RETRY, failed_attempts: '2' } } })).toBeNull();
    expect(retryOf({ ...ROW, ...{ retry: { ...RETRY, next_attempt_at: 'soon' } } })).toBeNull();
  });

  it('REQ-369: the label names the attempt that runs next', () => {
    expect(retryLabel(RETRY).attempt).toBe('attempt 3');
    expect(retryLabel(RETRY).at).not.toBe('');
  });
});
