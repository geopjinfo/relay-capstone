import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { narrate, narrationText, plainText, stepSentence } from '../../src/narrate.js';
import { WorkflowDefinition } from '../../src/workflows.js';

const SEEDS = z
  .object({ workflows: z.array(WorkflowDefinition) })
  .parse(
    JSON.parse(
      readFileSync(new URL('../../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
    ),
  ).workflows;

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

  it('REQ-327: a self-loop, an unset first step and odd params read honestly', () => {
    expect(narrationText(narrate(draft([wait('a', 'a', 5)])))).toContain('- Goes back to a.');
    expect(narrate(draft([wait('a', null)], '')).steps[0]?.text).toBe(
      'No first step is set, so the run ends.',
    );
    const act = (params: Record<string, unknown>) =>
      narrate(draft([{ id: 'o', type: 'order_action', params, next: null }])).steps[0]?.text;
    expect(act({ order_id: 'ord_1' })).toBe(
      'Acts on the order named by "ord_1", but no action is set.',
    );
    expect(act({ action: 'refnd', order_id: 'ord_1' })).toBe(
      'Acts on the order named by "ord_1" with the action "refnd".',
    );
    expect(act({ action: 'refund', order_id: 'ord_1', amount_usd: 12.5 })).toBe(
      'Refunds $12.5 of the order named by "ord_1".',
    );
  });

  it('REQ-327: inherited names like constructor never stand in for a type or a comparison', () => {
    const def = draft([
      {
        id: 'c',
        type: 'condition',
        params: { left: 'x', op: 'constructor', right: 'y' },
        on_true: 'k',
        on_false: null,
      },
      { id: 'k', type: 'constructor', next: null },
    ]);
    const text = narrationText(narrate(def, Object.fromEntries([['wait_event', 'Wait']])));
    expect(text).toContain('Checks whether "x" constructor "y".');
    expect(text).toContain('- k: Runs a constructor step.');
  });

  it('REQ-327: deep nesting is cut short, and a long never-runs list is capped', () => {
    const chain = Array.from({ length: 3000 }, (_, i) => ({
      id: `c${String(i)}`,
      type: 'condition',
      params: { left: 'a', op: 'equals', right: 'b' },
      on_true: i === 2999 ? null : `c${String(i + 1)}`,
      on_false: null,
    }));
    const text = narrationText(narrate(draft(chain)));
    expect(text).toContain('More steps follow, nested too deep to tell here.');
    expect(text).not.toContain('Never runs');
    const loose = Array.from({ length: 30 }, (_, i) => wait(`w${String(i)}`, null));
    expect(narrate(draft(loose)).notes[1]).toBe(
      'Never runs: w1, w2, w3, w4, w5, w6, w7, w8, w9, w10 and 19 more.',
    );
  });

  it('REQ-327: zero-width and other hidden characters are stripped too', () => {
    expect(plainText('a\u061cb\u200bc\u2060d\ufeffe')).toBe('a b c d e');
    expect(plainText(`${'x'.repeat(78)}\u{1f600}\u{1f600}\u{1f600}`)).toBe(`${'x'.repeat(78)}…`);
  });
});

describe('REQ-494: imported operation narration', () => {
  it('REQ-494: names the method, operation, integration and pinned version', () => {
    const step = {
      id: 'charge',
      type: 'call_operation',
      params: { integration: 'stripe', version: 3, operation: 'PostCharges', method: 'POST' },
      next: null,
    };
    expect(stepSentence(step)).toBe('Calls POST PostCharges on stripe version 3.');
  });

  it('REQ-494: a half-picked step says what is missing and hides control characters', () => {
    const step = {
      id: 'c',
      type: 'call_operation',
      params: { integration: 'git\u202ehub' },
      next: null,
    };
    expect(stepSentence(step)).toBe('Calls (no operation) on git hub.');
  });
});
