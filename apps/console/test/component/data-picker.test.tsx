// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogNode } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

// Shaped as `GET /catalog` derives them (REQ-311), trimmed to what these tests read.
function entry(
  type: string,
  props: Record<string, { type: string; enum?: string[] }>,
  opts: {
    templatable: string[];
    output?: Record<string, unknown>;
    outputParam?: string;
    labels: Record<string, { label: string; widget?: 'textarea' | 'select' | 'json' | 'schema' }>;
  },
): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties: props, additionalProperties: false },
    templatable: opts.templatable,
    output_schema: opts.output === undefined ? null : { type: 'object', properties: opts.output },
    output_schema_param: opts.outputParam ?? null,
    ui: { name: type, description: `${type}.`, icon: 'box', category: 'app', fields: opts.labels },
  };
}

const NODES: CatalogNode[] = [
  entry(
    'http_request',
    {
      method: { type: 'string', enum: ['GET', 'POST'] },
      url: { type: 'string' },
      body: { type: 'object' },
    },
    {
      templatable: ['url', 'body'],
      output: { status: { type: 'number' } },
      labels: {
        method: { label: 'Method', widget: 'select' },
        url: { label: 'URL' },
        body: { label: 'Body', widget: 'json' },
      },
    },
  ),
  entry(
    'ai',
    { prompt: { type: 'string' }, output_schema: { type: 'object' } },
    {
      templatable: ['prompt'],
      outputParam: 'output_schema',
      labels: {
        prompt: { label: 'Instructions', widget: 'textarea' },
        output_schema: { label: 'Answers', widget: 'schema' },
      },
    },
  ),
  entry(
    'condition',
    { left: { type: 'string' }, op: { type: 'string' }, right: { type: 'string' } },
    {
      templatable: ['left', 'right'],
      output: { result: { type: 'boolean' } },
      labels: { left: { label: 'Left' }, op: { label: 'Op' }, right: { label: 'Right' } },
    },
  ),
  entry(
    'approval',
    { message: { type: 'string' } },
    {
      templatable: ['message'],
      output: { approved: { type: 'boolean' } },
      labels: { message: { label: 'Message to the approver', widget: 'textarea' } },
    },
  ),
  entry(
    'order_action',
    { action: { type: 'string', enum: ['refund'] }, order_id: { type: 'string' } },
    {
      templatable: ['order_id'],
      output: { reference_id: { type: 'string', title: 'Refund reference' } },
      labels: { action: { label: 'Action', widget: 'select' }, order_id: { label: 'Order' } },
    },
  ),
  entry(
    'notify',
    {
      channel: { type: 'string', enum: ['email', 'chat'] },
      to: { type: 'string' },
      subject: { type: 'string' },
      message: { type: 'string' },
    },
    {
      templatable: ['to', 'subject', 'message'],
      output: { delivered: { type: 'boolean' } },
      labels: {
        channel: { label: 'Send by', widget: 'select' },
        to: { label: 'To' },
        subject: { label: 'Subject' },
        message: { label: 'Message', widget: 'textarea' },
      },
    },
  ),
];

async function openBuilder(workflow = workflowFor(WF), extra: Record<string, Responder> = {}) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      'GET /catalog': () => json(200, { nodes: NODES, triggers: [] }),
      ...extra,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const user = userEvent.setup();
  const select = async (id: string) => {
    const found = canvas.querySelector(`[data-id="${id}"]`);
    if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
    found.focus();
    await user.keyboard('{Enter}');
    const form = await screen.findByRole('region', { name: /^Settings/ });
    // The catalog answers after the first paint; the fields come with it.
    await within(form).findAllByRole('button', { name: /^Insert data into/ });
    return form;
  };
  return { user, select, calls: view.calls };
}

/** What a chip says, without its remove button. */
function chipWords(li: HTMLElement): string {
  return [...li.childNodes]
    .filter((n) => n.nodeName !== 'BUTTON')
    .map((n) => n.textContent)
    .join('');
}

/** The triage seed with the No branch joining the refund path at notify_customer. */
function joined() {
  const wf = workflowFor(WF);
  return {
    ...wf,
    definition: {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'route' ? { ...n, on_false: 'notify_customer' } : n,
      ),
    },
  };
}

describe('builder data picker and chips', () => {
  it('REQ-319: Insert data lists what the step can read and puts the pick at the cursor', async () => {
    const { user, select } = await openBuilder();
    const form = await select('notify_customer');
    const message = within(form).getByRole('textbox', { name: 'Message' });
    // Only templatable text fields get the picker.
    expect(within(form).queryByRole('button', { name: 'Insert data into Send by…' })).toBeNull();
    if (!(message instanceof HTMLTextAreaElement)) throw new Error('Message is a textarea');
    message.focus();
    message.setSelectionRange(0, 0);
    await user.click(within(form).getByRole('button', { name: 'Insert data into Message…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Insert data into Message' });
    const groups = within(dialog).getAllByRole('group');
    expect(groups.map((g) => g.querySelector('legend')?.textContent)).toEqual([
      'Input',
      'Step: classify',
      'Step: route',
      'Step: refund_gate',
      'Step: issue_refund',
    ]);
    expect(within(dialog).getByRole('radio', { name: /Refund reference/ })).toBeInTheDocument();
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('radio', { name: /^Summary/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Insert' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(message).toHaveValue(
      '{{nodes.classify.output.summary}}Your refund has been approved and is on its way. Reference: {{nodes.issue_refund.output.reference_id}}',
    );
    await waitFor(() => {
      expect(message).toHaveFocus();
    });
    expect(message).toHaveProperty('selectionStart', 33);
    const chips = within(form).getByRole('group', { name: 'Data in Message' });
    expect(within(chips).getAllByRole('listitem').map(chipWords)).toEqual([
      'classify › Summary',
      'issue_refund › Refund reference',
    ]);
    // The insert is its own undo step: typing after it comes off first, then the insert.
    const before =
      'Your refund has been approved and is on its way. Reference: {{nodes.issue_refund.output.reference_id}}';
    await user.keyboard('!');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(form).getByRole('textbox', { name: 'Message' })).toHaveValue(
      `{{nodes.classify.output.summary}}${before}`,
    );
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(form).getByRole('textbox', { name: 'Message' })).toHaveValue(before);
  });

  it('REQ-319: by keyboard alone: Escape returns to the button, the filter narrows, Down then Enter inserts', async () => {
    const { user, select } = await openBuilder();
    const form = await select('issue_refund');
    const open = within(form).getByRole('button', { name: 'Insert data into Order…' });
    // Escape changes nothing and puts focus back on the button.
    await user.click(open);
    await screen.findByRole('alertdialog', { name: 'Insert data into Order' });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(open).toHaveFocus();
    });
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', { name: 'Insert data into Order' });
    await user.keyboard('prior');
    expect(
      within(dialog)
        .getAllByRole('radio')
        .map((r) => r.getAttribute('value')),
    ).toEqual(['nodes.classify.output.priority']);
    await user.keyboard('{ArrowDown}{Enter}');
    const order = within(form).getByRole('textbox', { name: 'Order' });
    await waitFor(() => {
      expect(order).toHaveValue('{{trigger.body.order_id}}{{nodes.classify.output.priority}}');
    });
  });

  it('REQ-319: a step that runs on some paths only says so in the picker and on its chip', async () => {
    const { user, select } = await openBuilder(joined());
    const form = await select('notify_customer');
    const chips = within(form).getByRole('group', { name: 'Data in Message' });
    expect(within(chips).getByRole('listitem')).toHaveTextContent(
      'issue_refund › Refund reference(only on some paths)',
    );
    await user.click(within(form).getByRole('button', { name: 'Insert data into Message…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Insert data into Message' });
    const refund = within(dialog)
      .getAllByRole('group')
      .find((g) => g.querySelector('legend')?.textContent.startsWith('Step: issue_refund'));
    expect(refund?.querySelector('legend')).toHaveTextContent(/Only on some paths/);
    expect(refund).toHaveAccessibleName(/Only on some paths/);
    // Each radio names its source and availability, since arrow keys cross groups.
    expect(
      within(dialog).getByRole('radio', {
        name: 'Refund reference from Step: issue_refund, only on some paths',
      }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('radio', { name: 'Everything from Input' }),
    ).toBeInTheDocument();
  });

  it('REQ-319: chips name a path that is not data and a step that never runs before this one', async () => {
    const wf = workflowFor(WF);
    const def = {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'notify_support'
          ? {
              ...n,
              params: {
                ...n.params,
                message:
                  '{{nodes.issue_refund.output.reference_id}} {{env.API_KEY}} {{nodes.gone.output.x}}',
              },
            }
          : n,
      ),
    };
    const { select } = await openBuilder({ ...wf, definition: def });
    const form = await select('notify_support');
    const chips = within(form).getByRole('group', { name: 'Data in Message' });
    expect(within(chips).getAllByRole('listitem').map(chipWords)).toEqual([
      'issue_refund › Reference id(never runs before this step)',
      'Not data(not data: only input and step output can be read)',
      "gone › X(that step doesn't exist)",
    ]);
    expect(
      within(chips).getByRole('button', {
        name: 'Remove issue_refund › Reference id, never runs before this step',
      }),
    ).toBeInTheDocument();
    expect(await axeViolations(form)).toEqual([]);
  });

  it('REQ-319: Show raw switches chips to their template text, and remove takes one out as one undo step', async () => {
    const { user, select } = await openBuilder();
    const form = await select('refund_gate');
    const chips = within(form).getByRole('group', { name: 'Data in Message to the approver' });
    const raw = within(chips).getByRole('button', { name: 'Show raw' });
    expect(raw).toHaveAttribute('aria-pressed', 'false');
    await user.click(raw);
    expect(raw).toHaveAttribute('aria-pressed', 'true');
    expect(within(chips).getAllByRole('listitem')[0]).toHaveTextContent(
      '{{trigger.body.order_id}}',
    );
    await user.click(
      within(chips).getByRole('button', { name: 'Remove {{trigger.body.order_id}}' }),
    );
    const box = within(form).getByRole('textbox', { name: 'Message to the approver' });
    expect(box).toHaveValue(
      'Refund requested for order  ({{nodes.classify.output.priority}} priority): {{nodes.classify.output.summary}}',
    );
    await waitFor(() => {
      expect(box).toHaveFocus();
    });
    await user.type(box, 'x');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(form).getByRole('textbox', { name: 'Message to the approver' })).toHaveValue(
      'Refund requested for order {{trigger.body.order_id}} ({{nodes.classify.output.priority}} priority): {{nodes.classify.output.summary}}',
    );
  });

  it('REQ-319: pasting into a field takes plain text, and a pasted reference becomes a chip', async () => {
    const { user, select } = await openBuilder();
    const form = await select('notify_customer');
    const subject = within(form).getByRole('textbox', { name: 'Subject' });
    await user.clear(subject);
    // A native field takes only the text of a paste (D-980); the reference in it becomes a chip.
    await user.paste('Order {{trigger.body.order_id}}');
    expect(subject).toHaveValue('Order {{trigger.body.order_id}}');
    const chips = within(form).getByRole('group', { name: 'Data in Subject' });
    expect(within(chips).getByRole('listitem')).toHaveTextContent('Input › Order id');
  });

  it('REQ-319: example values come from the trigger sample and step pins in the samples store', async () => {
    const summary = (id: string, kind: 'trigger' | 'pin', node: string | null) => ({
      id,
      kind,
      node_id: node,
      name: id,
      contains_personal_data: true,
      source_run_id: null,
      created_by: null,
      created_at: '2026-12-05T00:00:00Z',
      updated_at: '2026-12-05T00:00:00Z',
      expires_at: '2027-01-04T00:00:00Z',
    });
    const { user, select, calls } = await openBuilder(workflowFor(WF), {
      [`GET /workflows/${WF}/samples`]: () =>
        json(200, {
          samples: [
            summary('smp_1', 'trigger', null),
            summary('smp_2', 'trigger', null),
            summary('pin_1', 'pin', 'classify'),
            summary('pin_2', 'pin', 'route'),
            // A pin for a step the definition no longer has isn't read.
            summary('pin_3', 'pin', 'deleted_step'),
          ],
        }),
      // One failed read keeps the rest and says some examples didn't load.
      [`GET /workflows/${WF}/samples/pin_2`]: () =>
        json(500, { error: { code: 'internal', message: 'x' } }),
      [`GET /workflows/${WF}/samples/smp_1`]: () =>
        json(200, { ...summary('smp_1', 'trigger', null), data: { order_id: 'A-1001' } }),
      [`GET /workflows/${WF}/samples/pin_1`]: () =>
        json(200, {
          ...summary('pin_1', 'pin', 'classify'),
          data: { category: 'refund_request', summary: 'Wants a refund' },
        }),
    });
    const form = await select('notify_customer');
    // Nothing is read from the store until a picker opens.
    expect(calls.some((c) => c.path.includes('/samples'))).toBe(false);
    await user.click(within(form).getByRole('button', { name: 'Insert data into Message…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Insert data into Message' });
    expect(
      await within(dialog).findByText(
        "Some example values didn't load. The fields are still right.",
      ),
    ).toBeInTheDocument();
    expect(
      calls.filter((c) => c.path.includes('/samples/')).map((c) => c.path.split('/').at(-1)),
    ).toEqual(['smp_1', 'pin_1', 'pin_2']);
    expect(
      within(dialog).getByRole('radio', { name: 'Order id from Input' }),
    ).toHaveAccessibleDescription('Example: A-1001 trigger.body.order_id');
    expect(
      within(dialog).getByRole('radio', { name: 'Summary from Step: classify' }),
    ).toHaveAccessibleDescription('Example: Wants a refund nodes.classify.output.summary');
  });

  it('REQ-319: without a samples store the definition’s first usage example gives the input values', async () => {
    const wf = workflowFor(WF);
    const def = {
      ...wf.definition,
      usage: {
        when_to_use: 'Support tickets.',
        input_schema: { type: 'object', properties: { order_id: { type: 'string' } } },
        examples: [{ name: 'Refund', input: { order_id: 'ord_1001' } }],
      },
    };
    const { user, select } = await openBuilder({ ...wf, definition: def });
    const form = await select('classify');
    await user.click(within(form).getByRole('button', { name: 'Insert data into Instructions…' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Insert data into Instructions',
    });
    expect(
      within(dialog).getByRole('radio', { name: 'Order id from Input' }),
    ).toHaveAccessibleDescription('Example: ord_1001 trigger.body.order_id');
    // The first step reads only the input.
    expect(
      within(dialog)
        .getAllByRole('group')
        .map((g) => g.querySelector('legend')?.textContent),
    ).toEqual(['Input']);
    expect(within(dialog).queryByText(/example values didn't load/)).toBeNull();
  });

  it('REQ-319: a samples store failure says the examples didn’t load, and the fields still list', async () => {
    const { user, select } = await openBuilder(workflowFor(WF), {
      [`GET /workflows/${WF}/samples`]: () =>
        json(500, { error: { code: 'internal', message: 'x' } }),
    });
    const form = await select('notify_support');
    await user.click(within(form).getByRole('button', { name: 'Insert data into Message…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Insert data into Message' });
    expect(
      await within(dialog).findByText(
        "Some example values didn't load. The fields are still right.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: /^Category/ })).toBeInTheDocument();
  });

  it('REQ-319: a JSON param shows its data as chips but offers no Insert data at the caret', async () => {
    const wf = workflowFor(WF);
    const def = {
      ...wf.definition,
      nodes: wf.definition.nodes.map((n) =>
        n.id === 'notify_support'
          ? {
              id: n.id,
              type: 'http_request',
              params: {
                method: 'POST',
                url: 'https://hooks.example.test/support',
                body: { note: '{{nodes.classify.output.summary}}' },
              },
              next: null,
            }
          : n,
      ),
    };
    const { select } = await openBuilder({ ...wf, definition: def });
    const form = await select('notify_support');
    expect(within(form).getByRole('button', { name: 'Insert data into URL…' })).toBeInTheDocument();
    expect(within(form).queryByRole('button', { name: 'Insert data into Body…' })).toBeNull();
    const chips = within(form).getByRole('group', { name: 'Data in Body' });
    expect(within(chips).getAllByRole('listitem').map(chipWords)).toEqual(['classify › Summary']);
  });
});
