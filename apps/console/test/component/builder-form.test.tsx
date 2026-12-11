// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogNode } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

// Shaped as `GET /catalog` derives them (REQ-311), trimmed to what these tests read.
function entry(
  type: string,
  properties: Record<string, unknown>,
  required: string[],
  ui: CatalogNode['ui'],
): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties, required, additionalProperties: false },
    templatable: [],
    output_schema: null,
    output_schema_param: null,
    ui,
  };
}
const ui = (name: string, fields: NonNullable<CatalogNode['ui']>['fields']) => ({
  name,
  description: `${name}.`,
  icon: 'box',
  category: 'app' as const,
  fields,
});

const NODES: CatalogNode[] = [
  entry(
    'http_request',
    {
      method: { type: 'string', enum: ['GET', 'POST'] },
      url: { type: 'string', pattern: '\\S' },
      body: { type: 'object' },
    },
    ['method', 'url'],
    ui('Call an API', {
      method: { label: 'Method', widget: 'select', option_labels: { GET: 'GET (read)' } },
      url: { label: 'URL', placeholder: 'https://api.example.com/orders' },
      body: { label: 'Body', widget: 'json' },
    }),
  ),
  entry(
    'delay',
    { seconds: { type: 'number', minimum: 0, maximum: 2_592_000 } },
    ['seconds'],
    ui('Wait', { seconds: { label: 'Wait for', widget: 'duration', help: 'Up to 30 days.' } }),
  ),
  entry(
    'notify',
    {
      channel: { type: 'string', enum: ['email', 'chat'] },
      to: { type: 'string', pattern: '\\S' },
      subject: { type: 'string' },
      message: { type: 'string', pattern: '\\S' },
    },
    ['channel', 'to', 'message'],
    ui('Send a message', {
      channel: {
        label: 'Send by',
        widget: 'select',
        option_labels: { email: 'Email', chat: 'Chat' },
      },
      to: { label: 'To' },
      subject: { label: 'Subject', help: 'Email only.' },
      message: { label: 'Message', widget: 'textarea' },
    }),
  ),
  entry(
    'approval',
    { message: { type: 'string', pattern: '\\S' } },
    ['message'],
    ui('Ask for approval', { message: { label: 'Message to the approver', widget: 'textarea' } }),
  ),
  entry(
    'order_action',
    {
      action: { type: 'string', enum: ['refund', 'replacement'] },
      order_id: { type: 'string', pattern: '\\S' },
      amount_usd: { type: 'number', minimum: 0 },
    },
    ['action', 'order_id'],
    ui('Act on an order', {
      action: {
        label: 'Action',
        widget: 'select',
        option_labels: { refund: 'Refund', replacement: 'Send a replacement' },
      },
      order_id: { label: 'Order', placeholder: 'ord_1001' },
      amount_usd: { label: 'Refund amount (USD)', widget: 'currency', help: 'Refunds only.' },
    }),
  ),
];

async function openBuilder(workflow = workflowFor(WF)) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      // No `ai` entry: the classify step stands for a type the catalog doesn't list.
      'GET /catalog': () => json(200, { nodes: NODES, triggers: [] }),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

async function select(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  target.focus();
  await user.keyboard('{Enter}');
  return screen.findByRole('region', { name: /^Settings/ });
}

async function addStep(
  user: ReturnType<typeof userEvent.setup>,
  canvas: HTMLElement,
  pick: RegExp,
) {
  await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
  await user.click(within(dialog).getByRole('radio', { name: pick }));
  await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
  return screen.findByRole('region', { name: /^Settings/ });
}

describe('builder form panel', () => {
  it('REQ-318: a selected step shows a form generated from its params schema and overlay', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'issue_refund'));
    expect(form).toHaveAccessibleName('Settings: Act on an order');
    const action = within(form).getByRole('combobox', { name: 'Action' });
    expect(action).toHaveValue('refund');
    expect(within(action).getByRole('option', { name: 'Send a replacement' })).toBeInTheDocument();
    expect(action).toHaveAttribute('aria-required', 'true');
    expect(within(form).getByRole('textbox', { name: 'Order' })).toHaveValue(
      '{{trigger.body.order_id}}',
    );
    const amount = within(form).getByRole('textbox', { name: 'Refund amount (USD)' });
    expect(amount).toHaveValue('');
    expect(amount).toHaveAttribute('aria-required', 'false');
    expect(amount).toHaveAccessibleDescription('Refunds only.');
  });

  it('REQ-318: the plain step name is separate from the node id templates use', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'refund_gate'));
    const name = within(form).getByRole('textbox', { name: 'Name' });
    expect(name).toHaveAccessibleDescription(/Templates keep using the ID: refund_gate/);
    await user.type(name, 'Refund approval');
    const gate = card(canvas, 'refund_gate');
    await waitFor(() => {
      expect(within(gate).getByText('Refund approval')).toBeInTheDocument();
    });
    expect(within(gate).getByText('refund_gate · approval')).toBeInTheDocument();
    // The id didn't change: the card's edges still name it.
    expect(
      within(canvas).getByRole('button', {
        name: 'Add a step: refund_gate to issue_refund, approved',
      }),
    ).toBeInTheDocument();
  });

  it('REQ-318: currency takes dollars and cents, and a value lands in the definition as a number', async () => {
    const { canvas, user } = await openBuilder();
    let form = await select(user, card(canvas, 'issue_refund'));
    const amount = within(form).getByRole('textbox', { name: 'Refund amount (USD)' });
    await user.type(amount, '12.345');
    expect(amount).toHaveAttribute('aria-invalid', 'true');
    expect(amount).toHaveAccessibleDescription(
      'Refunds only. Enter Refund amount (USD) in dollars and cents, like 12.50.',
    );
    await user.type(amount, '{Backspace}');
    expect(amount).toHaveAttribute('aria-invalid', 'false');
    // Undo takes the typed value back in one step; redo shows it as the number stored.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    form = screen.getByRole('region', { name: /^Settings/ });
    expect(within(form).getByRole('textbox', { name: 'Refund amount (USD)' })).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    expect(within(form).getByRole('textbox', { name: 'Refund amount (USD)' })).toHaveValue('12.34');
  });

  it('REQ-318: a required field left empty says so and keeps the last good value', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'notify_customer'));
    const to = within(form).getByRole('textbox', { name: 'To' });
    await user.clear(to);
    expect(to).toHaveAttribute('aria-invalid', 'true');
    expect(within(form).getByText('To is required.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('REQ-318: one field typed into is one undo step', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'notify_customer'));
    const subject = within(form).getByRole('textbox', { name: 'Subject' });
    const before = 'Your refund for order {{trigger.body.order_id}}';
    expect(subject).toHaveValue(before);
    await user.clear(subject);
    await user.type(subject, 'Refund sent');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(form).getByRole('textbox', { name: 'Subject' })).toHaveValue(before);
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('REQ-318: typing back to the focus value leaves no no-op undo step', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'notify_customer'));
    const subject = within(form).getByRole('textbox', { name: 'Subject' });
    const to = within(form).getByRole('textbox', { name: 'To' });
    const before = 'Your refund for order {{trigger.body.order_id}}';
    await user.clear(subject);
    await user.type(subject, 'Refund sent');
    await user.click(to);
    await user.type(to, 'x');
    await waitFor(() => {
      expect(to).toHaveValue('{{trigger.body.customer_email}}x');
    });
    await user.type(to, '{Backspace}');
    await waitFor(() => {
      expect(to).toHaveValue('{{trigger.body.customer_email}}');
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(form).getByRole('textbox', { name: 'Subject' })).toHaveValue(before);
  });

  it('REQ-318: the duration widget stores seconds and keeps the schema bound in words', async () => {
    const { canvas, user } = await openBuilder();
    const form = await addStep(user, canvas, /Wait/);
    const amount = within(form).getByRole('textbox', { name: 'Wait for' });
    expect(within(form).getByText('Wait for is required.')).toBeInTheDocument();
    const unit = within(form).getByRole('combobox', { name: 'Unit for Wait for' });
    await user.type(amount, '31');
    await user.selectOptions(unit, 'days');
    expect(within(form).getByText('Wait for must be at most 30 days.')).toBeInTheDocument();
    await user.selectOptions(unit, 'hours');
    expect(amount).toHaveAttribute('aria-invalid', 'false');
    // 31 hours is stored as 111600 seconds and comes back in the largest whole unit.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    expect(within(form).getByRole('textbox', { name: 'Wait for' })).toHaveValue('31');
    expect(within(form).getByRole('combobox', { name: 'Unit for Wait for' })).toHaveValue('hours');
  });

  it('REQ-318: a JSON field takes an object only', async () => {
    const { canvas, user } = await openBuilder();
    const form = await addStep(user, canvas, /Call an API/);
    const body = within(form).getByRole('textbox', { name: 'Body' });
    await user.type(body, '[[1]');
    expect(
      within(form).getByText('Body must be a JSON object, like {"key": "value"}.'),
    ).toBeInTheDocument();
    await user.clear(body);
    await user.type(body, '{{"id": 1}');
    expect(body).toHaveAttribute('aria-invalid', 'false');
    expect(within(form).getByRole('textbox', { name: 'URL' })).toHaveAttribute(
      'placeholder',
      'https://api.example.com/orders',
    );
  });

  it('REQ-318: a step whose type the catalog lacks gets a notice instead of a form', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'classify'));
    expect(form).toHaveAccessibleName('Settings');
    expect(
      within(form).getByText("The catalog has no ai step, so its settings can't be shown here."),
    ).toBeInTheDocument();
    expect(within(form).getAllByRole('textbox')).toHaveLength(1);
  });

  it('REQ-318: the form panel has no axe violations', async () => {
    const { canvas, user, container } = await openBuilder();
    await select(user, card(canvas, 'issue_refund'));
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-318: a field left and edited again is a new undo step', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'notify_customer'));
    const subject = () => within(form).getByRole('textbox', { name: 'Subject' });
    await user.clear(subject());
    await user.type(subject(), 'A');
    await user.click(within(form).getByRole('textbox', { name: 'To' }));
    await user.type(subject(), 'B');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(subject()).toHaveValue('A');
  });

  it('REQ-318: a step that gets a deleted step’s id back starts with no name', async () => {
    const { canvas, user } = await openBuilder();
    let form = await addStep(user, canvas, /Wait/);
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'Cool-off');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="delay"]')).toBeNull();
    });
    form = await addStep(user, canvas, /Wait/);
    expect(within(form).getByRole('textbox', { name: 'Name' })).toHaveValue('');
    expect(within(card(canvas, 'delay')).queryByText('Cool-off')).toBeNull();
  });

  it('REQ-318: a named card says its name first, and a name is at most 120 characters', async () => {
    const { canvas, user } = await openBuilder();
    const form = await select(user, card(canvas, 'refund_gate'));
    const name = within(form).getByRole('textbox', { name: 'Name' });
    expect(name).toHaveAttribute('maxLength', '120');
    await user.type(name, 'Refund approval');
    await waitFor(() => {
      expect(card(canvas, 'refund_gate')).toHaveAccessibleName(
        /^Refund approval, refund_gate, approval step/,
      );
    });
  });

  it('REQ-318: params the catalog does not list are named as ones publish refuses', async () => {
    const wf = workflowFor(WF);
    const nodes = wf.definition.nodes.map((n) =>
      n.id === 'refund_gate' ? { ...n, params: { ...n.params, reason: 'x' } } : n,
    );
    const { canvas, user } = await openBuilder({ ...wf, definition: { ...wf.definition, nodes } });
    const form = await select(user, card(canvas, 'refund_gate'));
    expect(
      within(form).getByText(
        "Publish refuses settings the catalog doesn't list for this step: reason.",
      ),
    ).toBeInTheDocument();
  });
});
