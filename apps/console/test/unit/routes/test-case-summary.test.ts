import { describe, expect, it } from 'vitest';
import type { TestCaseResult } from '@relay/contract';
import { expectLines, runSummary } from '../../../src/routes/test-case-summary.js';

const result = (status: TestCaseResult['status']): TestCaseResult => ({
  name: status,
  status,
  mismatches: [],
  end_status: null,
  steps_executed: 0,
});

describe('test case summary (REQ-337)', () => {
  it('REQ-337: a case with no expect keeps the old rule, succeeded or stopped', () => {
    expect(expectLines({})).toEqual([{ term: 'Ends', detail: 'succeeded or stopped' }]);
  });

  it('REQ-337: an expect without status accepts any end, as the checker does', () => {
    expect(expectLines({ expect: { path: ['a', 'b'] } })).toEqual([
      { term: 'Ends', detail: 'any way' },
      { term: 'Steps that succeed', detail: 'a → b' },
    ]);
  });

  it('REQ-337: every expectation kind reads as a line', () => {
    expect(
      expectLines({
        expect: { status: 'failed', path: [], sends: ['x', 'y'], outputs: { a: {}, b: { k: 1 } } },
      }),
    ).toEqual([
      { term: 'Ends', detail: 'failed' },
      { term: 'Steps that succeed', detail: 'none' },
      { term: 'Sends', detail: 'x, y' },
      { term: 'Checks the output of', detail: 'a, b' },
    ]);
    expect(expectLines({ expect: { sends: [] } })).toContainEqual({
      term: 'Sends',
      detail: 'nothing',
    });
  });

  it('REQ-337: the run summary always counts passes and names failures only when there are some', () => {
    expect(runSummary([])).toBe('No test cases to run.');
    expect(runSummary([result('passed'), result('passed')])).toBe('2 passed');
    expect(runSummary([result('failed'), result('invalid'), result('passed')])).toBe(
      '1 passed, 1 failed, 1 couldn’t run',
    );
    expect(runSummary([result('failed')])).toBe('0 passed, 1 failed');
  });
});
