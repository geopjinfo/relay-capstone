/**
 * The hosted trial's refund showcase (REQ-585, D-1609). A copy of the wf_refund_once template
 * with its AI policy check swapped for a rule on the delivery age, because the mock model answers
 * in prose and the trial runs on it. The name says so, so no visitor reads the decline or the
 * refund as a model's call. Manual trigger: the trial starts it through /demo, and it has no
 * webhook secret to leak.
 */
export const DEMO_SHOWCASE_SEEDS = {
  workflows: [
    {
      id: 'wf_refund_once_demo',
      name: 'Refund once (demo, rule-based check)',
      description:
        'A rule checks the refund against a 30-day window, a person approves it, and the refund goes out once under its idempotency key before the customer gets an email. The policy check is a fixed rule here, not a model.',
      trigger: { type: 'manual' },
      entry: 'in_policy',
      limits: { max_steps: 20, timeout_seconds: 600, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'in_policy',
          type: 'condition',
          params: { left: '{{trigger.body.days_since_delivery}}', op: 'less_than', right: '31' },
          on_true: 'over_limit',
          on_false: 'explain_decline',
        },
        {
          id: 'over_limit',
          type: 'condition',
          params: { left: '{{trigger.body.amount_usd}}', op: 'greater_than', right: '200' },
          on_true: 'manager_gate',
          on_false: 'agent_gate',
        },
        {
          id: 'manager_gate',
          type: 'approval',
          params: {
            message:
              'Refund of ${{trigger.body.amount_usd}} on order {{trigger.body.order_id}} is over the limit and needs a manager.',
          },
          next: 'issue_refund',
        },
        {
          id: 'agent_gate',
          type: 'approval',
          params: {
            message:
              'Refund of ${{trigger.body.amount_usd}} on order {{trigger.body.order_id}}, delivered {{trigger.body.days_since_delivery}} days ago.',
          },
          next: 'issue_refund',
        },
        {
          id: 'issue_refund',
          type: 'order_action',
          params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
          next: 'email_customer',
        },
        {
          id: 'email_customer',
          type: 'notify',
          params: {
            channel: 'email',
            to: '{{trigger.body.customer_email}}',
            subject: 'Your refund for order {{trigger.body.order_id}}',
            message:
              'Your refund of ${{trigger.body.amount_usd}} is on its way. Reference: {{nodes.issue_refund.output.reference_id}}',
          },
          next: null,
        },
        {
          id: 'explain_decline',
          type: 'notify',
          params: {
            channel: 'email',
            to: '{{trigger.body.customer_email}}',
            subject: 'About your refund request for order {{trigger.body.order_id}}',
            message:
              'This order was delivered more than 30 days ago, so it is outside our refund window. Reply to this email and a person will look again.',
          },
          next: null,
        },
      ],
    },
  ],
} as const;
