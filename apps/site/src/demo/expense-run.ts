import type { DemoRun } from './model.js';

/** Recorded by `pnpm --filter @relay/site demo:record` (REQ-392); do not edit by hand. */
export const EXPENSE_RUN: DemoRun = {
  template: 'wf_expense_approval',
  trigger: {
    amount_usd: 125,
    description: 'Train fare',
  },
  events: [
    {
      kind: 'step',
      seq: 1,
      node: 'is_large',
      type: 'condition',
      status: 'succeeded',
      next: 'finance_gate',
      keys: [],
    },
    {
      kind: 'approval',
      node: 'finance_gate',
      decision: 'approve',
    },
    {
      kind: 'step',
      seq: 2,
      node: 'finance_gate',
      type: 'approval',
      status: 'succeeded',
      next: 'approved_notice',
      keys: [],
    },
    {
      kind: 'step',
      seq: 3,
      node: 'approved_notice',
      type: 'notify',
      status: 'succeeded',
      next: null,
      keys: ['sim:3'],
    },
    {
      kind: 'end',
      status: 'succeeded',
      steps: 3,
    },
  ],
};
