import { Run } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { SAMPLE_RUN } from '../../../src/getting-started/sample-run.js';
import { SEEDS } from '../../support/fixtures.js';

describe('sample run', () => {
  it('REQ-365: the recorded run is a valid run of the Expense approval seed, secret left out', () => {
    expect(Run.parse(SAMPLE_RUN)).toEqual(SAMPLE_RUN);
    const seed = SEEDS.find((s) => s.id === 'wf_expense_approval');
    if (!seed) throw new Error('no expense seed');
    expect(SAMPLE_RUN.definition).toEqual({ ...seed, trigger: { type: seed.trigger.type } });
    expect(Object.keys(seed.trigger).sort()).toEqual(['secret', 'type']);
  });

  it('REQ-365: the recording walks the approval path in order and ends succeeded', () => {
    expect(SAMPLE_RUN.steps.map((s) => [s.step_seq, s.node_id, s.status])).toEqual([
      [1, 'is_large', 'succeeded'],
      [2, 'finance_gate', 'succeeded'],
      [3, 'approved_notice', 'succeeded'],
    ]);
    expect(SAMPLE_RUN.status).toBe('succeeded');
    expect(SAMPLE_RUN.steps_executed).toBe(SAMPLE_RUN.steps.length);
  });
});
