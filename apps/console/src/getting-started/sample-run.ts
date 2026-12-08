import type { Run } from '@relay/contract';

const AT = (second: number): string => `2026-11-27T10:00:${String(second).padStart(2, '0')}.000Z`;

/**
 * A run of the pack's Expense approval seed, recorded once and kept here so the getting-started
 * list can show a run without starting one (REQ-365): in the graded profile it must create no
 * runs or approvals. A test holds the definition to the seed, secret left out.
 */
export const SAMPLE_RUN: Run = {
  run_id: 'run_sample',
  workflow_id: 'wf_expense_approval',
  workflow_name: 'Expense approval',
  status: 'succeeded',
  trigger_type: 'webhook',
  input: {
    amount_usd: 240,
    employee_email: 'sam@example.com',
    description: 'Team offsite lunch',
  },
  error: null,
  current_node_id: null,
  steps_executed: 3,
  max_steps: 20,
  ai_tokens_used: 0,
  cancel_requested_at: null,
  created_at: AT(0),
  started_at: AT(0),
  finished_at: AT(42),
  duration_ms: 42_000,
  definition: {
    id: 'wf_expense_approval',
    name: 'Expense approval',
    description:
      'Deterministic approval flow (no AI): expenses over $100 need a finance approval, smaller ones auto-approve. The smoke test drives this workflow.',
    trigger: { type: 'webhook' },
    entry: 'is_large',
    limits: { max_steps: 20, timeout_seconds: 300, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'is_large',
        type: 'condition',
        params: { left: '{{trigger.body.amount_usd}}', op: 'greater_than', right: '100' },
        on_true: 'finance_gate',
        on_false: 'auto_ok',
      },
      {
        id: 'finance_gate',
        type: 'approval',
        params: {
          message:
            'Expense of ${{trigger.body.amount_usd}} from {{trigger.body.employee_email}}: {{trigger.body.description}}',
        },
        next: 'approved_notice',
      },
      {
        id: 'approved_notice',
        type: 'notify',
        params: {
          channel: 'email',
          to: '{{trigger.body.employee_email}}',
          subject: 'Expense approved',
          message:
            'Your expense of ${{trigger.body.amount_usd}} ({{trigger.body.description}}) was approved after review.',
        },
        next: null,
      },
      {
        id: 'auto_ok',
        type: 'notify',
        params: {
          channel: 'email',
          to: '{{trigger.body.employee_email}}',
          subject: 'Expense auto-approved',
          message:
            'Your expense of ${{trigger.body.amount_usd}} ({{trigger.body.description}}) was auto-approved.',
        },
        next: null,
      },
    ],
  },
  steps: [
    {
      step_seq: 1,
      node_id: 'is_large',
      type: 'condition',
      status: 'succeeded',
      attempt: 1,
      input: { left: '240', op: 'greater_than', right: '100' },
      output: { result: true },
      error: null,
      attempts: [],
      tokens: null,
      idempotency_key: null,
      approval_id: null,
      next_attempt_at: null,
      resume_at: null,
      started_at: AT(0),
      finished_at: AT(0),
      duration_ms: 3,
    },
    {
      step_seq: 2,
      node_id: 'finance_gate',
      type: 'approval',
      status: 'succeeded',
      attempt: 1,
      input: { message: 'Expense of $240 from sam@example.com: Team offsite lunch' },
      output: { decision: 'approved', decided_by: 'finance@example.com' },
      error: null,
      attempts: [],
      tokens: null,
      idempotency_key: null,
      approval_id: 'apr_sample',
      next_attempt_at: null,
      resume_at: null,
      started_at: AT(0),
      finished_at: AT(41),
      duration_ms: 41_000,
    },
    {
      step_seq: 3,
      node_id: 'approved_notice',
      type: 'notify',
      status: 'succeeded',
      attempt: 1,
      input: {
        channel: 'email',
        to: 'sam@example.com',
        subject: 'Expense approved',
        message: 'Your expense of $240 (Team offsite lunch) was approved after review.',
      },
      output: { delivered: true, notification_id: 'ntf_sample' },
      error: null,
      attempts: [],
      tokens: null,
      idempotency_key: 'run_sample:3',
      approval_id: null,
      next_attempt_at: null,
      resume_at: null,
      started_at: AT(41),
      finished_at: AT(42),
      duration_ms: 180,
    },
  ],
};
