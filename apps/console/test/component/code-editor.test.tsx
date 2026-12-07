// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogNode, Workflow } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

const CODE: CatalogNode = {
  type: 'code',
  source: 'extension',
  description: null,
  side_effect: false,
  requires_approval: false,
  branches: [],
  params_schema: {
    type: 'object',
    properties: {
      language: { type: 'string', enum: ['javascript', 'typescript'] },
      source: { type: 'string' },
      input: { type: 'object' },
      output_schema: { type: 'object' },
    },
    required: ['language', 'source', 'input', 'output_schema'],
    additionalProperties: false,
  },
  templatable: ['input'],
  output_schema: null,
  output_schema_param: 'output_schema',
  ui: { name: 'Run code', description: 'Run code.', icon: 'box', category: 'code', fields: {} },
};

function withCodeStep(): Workflow {
  const w = workflowFor(WF);
  const code = {
    id: 'shape',
    type: 'code',
    params: {
      language: 'javascript',
      source: 'return { total: 42 };',
      input: { order: '{{trigger.body.order_id}}', note: 'Order {{trigger.body.order_id}}' },
      output_schema: {},
    },
    next: w.definition.entry,
  };
  return {
    ...w,
    definition: {
      ...w.definition,
      entry: 'shape',
      nodes: [code, ...w.definition.nodes],
      usage: {
        when_to_use: 'Orders.',
        input_schema: { type: 'object', properties: { order_id: { type: 'string' } } },
        examples: [{ name: 'One', input: { order_id: 'ord_1001' } }],
      },
    },
  };
}

const ndjson = (lines: unknown[]): Response =>
  new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });

const shapeEvent = (output: unknown) => ({
  type: 'step',
  seq: 1,
  node_id: 'shape',
  node_type: 'code',
  attempt: 1,
  status: 'succeeded',
  input: { input: { order: 'ord_1', note: 'Order ord_1' } },
  output,
  sent: [],
  at_ms: 1,
});

async function openCodeStep() {
  const sent: unknown[] = [];
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, withCodeStep()),
      'GET /catalog': () => json(200, { nodes: [CODE], triggers: [] }),
      'POST /sandbox/simulate': (call: Recorded) => {
        sent.push(JSON.parse(call.body ?? 'null'));
        return ndjson([
          shapeEvent({ total: 42, lines: [{ sku: 'a', qty: 1 }] }),
          { type: 'end', status: 'stopped', node_id: 'shape', steps_executed: 1, at_ms: 1 },
        ]);
      },
    },
  });
  const user = userEvent.setup();
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  const found = await waitFor(() => {
    const el = canvas.querySelector('[data-id="shape"]');
    if (!(el instanceof HTMLElement)) throw new Error('no shape card');
    return el;
  });
  found.focus();
  await user.keyboard('{Enter}');
  const settings = await screen.findByRole('region', { name: /^Settings/ });
  const code = await within(settings).findByRole('textbox', { name: 'Code (JavaScript)' });
  return { ...view, user, settings, code, sent };
}

describe('code step editor (REQ-498)', () => {
  it('REQ-498: a code step gets a monospace code box with its line and column', async () => {
    const { settings, code, user } = await openCodeStep();
    expect(code.tagName).toBe('TEXTAREA');
    expect(code).toHaveValue('return { total: 42 };');
    expect(code).toHaveAttribute('spellcheck', 'false');
    await user.click(code);
    await user.keyboard('{End}{Enter}x');
    expect(within(settings).getByText('Line 2, column 2')).toBeInTheDocument();
    expect(await axeViolations(settings)).toEqual([]);
  });

  it('REQ-498: Tab indents in the code box, and Escape then Tab moves on', async () => {
    const { code, user } = await openCodeStep();
    await user.click(code);
    if (code instanceof HTMLTextAreaElement) code.setSelectionRange(0, 0);
    await user.keyboard('{Tab}');
    expect(code).toHaveValue('  return { total: 42 };');
    expect(code).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(code).toHaveValue('return { total: 42 };');
    await user.keyboard('{Escape}{Tab}');
    expect(code).not.toHaveFocus();
  });

  it('REQ-498: the hints say what each input key holds and where it comes from', async () => {
    const { settings } = await openCodeStep();
    const hints = within(settings).getByRole('region', { name: 'What input holds' });
    const items = within(hints)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items[0]).toBe('input.order from Input › Order id, for example ord_1001');
    expect(items[1]).toBe('input.note: string (text)');
  });

  it('REQ-498: run code with sample goes to the simulator up to this step and shows its output and types', async () => {
    const { settings, user, sent } = await openCodeStep();
    await user.click(within(settings).getByRole('button', { name: 'Run code with sample' }));
    const last = await within(settings).findByRole('group', { name: 'Last sample run' });
    expect(sent[0]).toMatchObject({ stop_after: 'shape' });
    expect(within(last).getByText(/"total": 42/)).toBeInTheDocument();
    const hints = within(settings).getByRole('region', { name: 'What input holds' });
    expect(within(hints).getAllByText(': string')).toHaveLength(2);
  });

  it('REQ-498: the sample output becomes an editable output schema', async () => {
    const { settings, user } = await openCodeStep();
    await user.click(within(settings).getByRole('button', { name: 'Run code with sample' }));
    const last = await within(settings).findByRole('group', { name: 'Last sample run' });
    await user.click(
      within(last).getByRole('button', { name: 'Use this output as the output schema' }),
    );
    const schemaBox = within(settings).getByRole('textbox', { name: 'output_schema' });
    const schema: unknown = JSON.parse(
      schemaBox instanceof HTMLTextAreaElement ? schemaBox.value : '',
    );
    expect(schema).toEqual({
      type: 'object',
      properties: {
        total: { type: 'integer' },
        lines: {
          type: 'array',
          items: {
            type: 'object',
            properties: { sku: { type: 'string' }, qty: { type: 'integer' } },
            required: ['sku', 'qty'],
            additionalProperties: false,
          },
        },
      },
      required: ['total', 'lines'],
      additionalProperties: false,
    });
    // Still the generic JSON field, so the author edits the inferred schema in place.
    expect(schemaBox).not.toHaveAttribute('readonly');
  });
});
