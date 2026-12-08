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
  max_attempts: 5,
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

  it('REQ-369: the label names the attempt cap, and leaves it out when the api sent none or a bad one', () => {
    const before = Date.parse(RETRY.next_attempt_at) - 60_000;
    const older: Partial<typeof RETRY> = { ...RETRY };
    delete older.max_attempts;
    const read = (retry: unknown) => {
      const found = retryOf({ ...ROW, ...{ retry } });
      if (found === null) throw new Error('no retry');
      return retryLabel(found, before).attempt;
    };
    expect(read(RETRY)).toBe('attempt 3 of 5');
    expect(read(older)).toBe('attempt 3');
    expect(read({ ...RETRY, max_attempts: 0 })).toBe('attempt 3');
    expect(read({ ...RETRY, max_attempts: '5' })).toBe('attempt 3');
  });

  it('REQ-369: the label names the attempt that runs next', () => {
    const before = Date.parse(RETRY.next_attempt_at) - 60_000;
    expect(retryLabel(RETRY, before).attempt).toBe('attempt 3 of 5');
    expect(retryLabel(RETRY, before).when).toMatch(/^at \S/);
  });

  it('REQ-369: a retry on another day shows its date, and one already past reads as due now', () => {
    const at = new Date(RETRY.next_attempt_at);
    const sameDay = retryLabel(RETRY, at.getTime() - 60_000).when;
    const dayBefore = retryLabel(RETRY, at.getTime() - 86_400_000).when;
    expect(dayBefore).not.toBe(sameDay);
    expect(dayBefore.length).toBeGreaterThan(sameDay.length);
    expect(retryLabel(RETRY, at.getTime()).when).toBe('due now');
    expect(retryLabel(RETRY, at.getTime() + 5_000).when).toBe('due now');
  });
});
