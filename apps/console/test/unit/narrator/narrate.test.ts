import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { narrate, narrationText } from '../../../src/narrator/narrate.js';
import { SEEDS } from '../../support/fixtures.js';

function seed(id: string): WorkflowDefinition {
  const found = SEEDS.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no seed ${id}`);
  return found;
}

function draft(nodes: WorkflowDefinition['nodes'], entry = nodes[0]?.id ?? ''): WorkflowDefinition {
  return {
    id: 'wf_t',
    name: 't',
    trigger: { type: 'manual' },
    entry,
    limits: { max_steps: 10 },
    nodes,
  };
}

const wait = (id: string, next: string | null, seconds: unknown = 60) => ({
  id,
  type: 'delay',
  params: { seconds },
  next,
});

describe('REQ-327: narrator', () => {
  it('REQ-327: narrates the support triage seed', () => {
    expect(narrationText(narrate(seed('wf_support_triage')))).toBe(
      [
        'Starts when a webhook arrives.',
        '- classify: Asks AI to answer with category (refund_request, complaint or question), priority (low, medium or high) and summary.',
        '- route: Checks whether classify\'s category is "refund_request".',
        '  If yes:',
        '  - refund_gate: Waits for a person to approve. A rejection stops the run.',
        "  - issue_refund: Refunds in full the order named by the input's order_id.",
        `  - notify_customer: Emails the input's customer_email with the subject "Your refund for order [the input's order_id]".`,
        '  - The run ends.',
        '  If no:',
        '  - notify_support: Posts a chat message to "#support".',
        '  - The run ends.',
        'A run takes at most 50 steps.',
      ].join('\n'),
    );
  });

  it('REQ-327: narrates the expense approval seed', () => {
    expect(narrationText(narrate(seed('wf_expense_approval')))).toBe(
      [
        'Starts when a webhook arrives.',
        "- is_large: Checks whether the input's amount_usd is more than 100.",
        '  If yes:',
        '  - finance_gate: Waits for a person to approve. A rejection stops the run.',
        `  - approved_notice: Emails the input's employee_email with the subject "Expense approved".`,
        '  - The run ends.',
        '  If no:',
        `  - auto_ok: Emails the input's employee_email with the subject "Expense auto-approved".`,
        '  - The run ends.',
        'A run takes at most 20 steps.',
      ].join('\n'),
    );
  });

  it('REQ-327: narrates the slow fulfillment seed', () => {
    expect(narrationText(narrate(seed('wf_slow_fulfillment')))).toBe(
      [
        'Starts when someone starts it by hand or through the API.',
        `- confirm: Emails the input's customer_email with the subject "Order received".`,
        '- pack_delay: Waits 20 seconds.',
        '- create_shipment: Sends a POST request to "http://localhost:9210/shipments".',
        `- shipped_notice: Emails the input's customer_email with the subject "Order shipped".`,
        '- The run ends.',
        'A run takes at most 20 steps.',
      ].join('\n'),
    );
  });

  it('REQ-327: narrates the runaway seed with its loop and step cap', () => {
    expect(narrationText(narrate(seed('wf_runaway')))).toBe(
      [
        'Starts when someone starts it by hand or through the API.',
        '- check_order: Sends a GET request to "http://localhost:9210/orders/ord_2001".',
        `- is_shipped: Checks whether check_order's body.status is "shipped".`,
        '  If yes:',
        '  - done: Posts a chat message to "#ops".',
        '  - The run ends.',
        '  If no:',
        '  - hold: Waits 1 second.',
        '  - Goes back to check_order.',
        'A run takes at most 12 steps.',
      ].join('\n'),
    );
  });

  it('REQ-327: every seed reads the same each time and names every node it runs', () => {
    for (const def of SEEDS) {
      const text = narrationText(narrate(def));
      expect(narrationText(narrate(structuredClone(def)))).toBe(text);
      for (const n of def.nodes) expect(text).toContain(`- ${n.id}: `);
      expect(text).not.toContain('Never runs');
    }
  });

  it('REQ-327: a join says where it continues, and a missing target and unreachable steps are named', () => {
    const def = draft([
      {
        id: 'check',
        type: 'condition',
        params: { left: '{{trigger.body.n}}', op: 'less_than', right: 'ten' },
        on_true: 'shared',
        on_false: 'pause',
      },
      wait('pause', 'shared', 7200),
      wait('shared', 'ghost', 90),
      wait('orphan', null),
    ]);
    expect(narrationText(narrate(def))).toBe(
      [
        'Starts when someone starts it by hand or through the API.',
        `- check: Checks whether the input's n is less than "ten".`,
        '  If yes:',
        '  - shared: Waits 90 seconds.',
        "  - Goes to ghost, a step that doesn't exist.",
        '  If no:',
        '  - pause: Waits 2 hours.',
        '  - Continues at shared, described above.',
        'A run takes at most 10 steps.',
        'Never runs: orphan.',
      ].join('\n'),
    );
  });

  it('REQ-327: an empty draft, an unknown type and a schedule read plainly', () => {
    expect(narrate(draft([])).steps).toEqual([{ node_id: null, text: 'It has no steps yet.' }]);
    const def = {
      ...draft([
        { id: 'w', type: 'wait_event', next: null },
        { id: 'x', type: 'mystery', next: null },
      ]),
      trigger: { type: 'schedule', cron: '*/5 * * * *' },
    };
    const n = narrate(def, { wait_event: 'Wait for an event' });
    expect(n.start).toBe('Starts on the schedule "*/5 * * * *" (UTC).');
    expect(n.steps[0]?.text).toBe('Runs the Wait for an event step.');
    expect(narrate({ ...def, entry: 'x' }, {}).steps[0]?.text).toBe('Runs a mystery step.');
  });

  it('REQ-327: untrusted text loses control and bidi characters and is capped', () => {
    const def = draft([
      {
        id: 'n',
        type: 'notify',
        params: { channel: 'chat', to: `#a\u202e\n${'x'.repeat(200)}`, message: 'hi' },
        next: null,
      },
    ]);
    const text = narrate(def).steps[0]?.text ?? '';
    expect(text).not.toContain('\u202e');
    expect(text).not.toContain('\n');
    expect(text).toBe(`Posts a chat message to "#a ${'x'.repeat(76)}…".`);
  });
});
