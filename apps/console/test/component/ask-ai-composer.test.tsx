// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

// Shaped as `GET /catalog` derives them (REQ-311), trimmed to what these tests read.
function entry(
  type: string,
  props: Record<string, { type: string; enum?: string[] }>,
  templatable: string[],
  fields: NonNullable<CatalogNode['ui']>['fields'],
  outputParam: string | null = null,
): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties: props, additionalProperties: false },
    templatable,
    output_schema: null,
    output_schema_param: outputParam,
    ui: {
      name: type === 'ai' ? 'Ask AI' : type,
      description: '.',
      icon: 'box',
      category: 'app',
      fields,
    },
  };
}

const NODES: CatalogNode[] = [
  entry(
    'ai',
    { prompt: { type: 'string' }, output_schema: { type: 'object' } },
    ['prompt'],
    {
      prompt: { label: 'Instructions', widget: 'textarea' },
      output_schema: { label: 'Answers', widget: 'schema' },
    },
    'output_schema',
  ),
  entry(
    'condition',
    { left: { type: 'string' }, op: { type: 'string' }, right: { type: 'string' } },
    ['left', 'right'],
    { left: { label: 'Left' }, op: { label: 'Op' }, right: { label: 'Right' } },
  ),
  entry('approval', { message: { type: 'string' } }, ['message'], {
    message: { label: 'Message' },
  }),
];

async function openBuilder() {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: NODES, triggers: [] }),
      'POST /workflows/validate': () => json(200, { ok: true, errors: [], warnings: [], lint: [] }),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const user = userEvent.setup();
  const select = async (id: string, waitFor = 'Answers') => {
    const found = canvas.querySelector(`[data-id="${id}"]`);
    if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
    found.focus();
    await user.keyboard('{Enter}');
    const form = await screen.findByRole('region', { name: /^Settings/ });
    await within(form).findByText(waitFor, { selector: 'h4, label' });
    return form;
  };
  /** The definition the builder last sent to be checked: what's on screen. */
  const latest = async (check: (d: WorkflowDefinition) => void) => {
    await waitFor(
      () => {
        const sent = view.calls.filter((c) => c.path === '/workflows/validate').at(-1)?.body;
        const parsed: unknown = JSON.parse(sent ?? 'null');
        if (typeof parsed !== 'object' || parsed === null) throw new Error('nothing checked yet');
        const d = { ...workflowFor(WF).definition, ...parsed };
        check(d);
      },
      { timeout: 3_000 },
    );
  };
  return { user, select, latest, canvas };
}

const node = (d: WorkflowDefinition, id: string) => d.nodes.find((n) => n.id === id);
const valueOf = (el: HTMLElement): string =>
  el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : '';

describe('Ask AI composer', () => {
  it('REQ-321: a hand-written prompt keeps its field and offers the composer', async () => {
    const { select } = await openBuilder();
    const form = await select('classify');
    expect(valueOf(within(form).getByRole('textbox', { name: 'Instructions' }))).toContain(
      '{{trigger.body.message}}',
    );
    expect(within(form).getByRole('button', { name: 'Use the composer' })).toBeInTheDocument();
    // Opening a step it didn't write changes nothing.
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    expect(await axeViolations(form)).toEqual([]);
  });

  it('REQ-321: Use the composer fences each piece of data as an input, and Undo brings the prompt back', async () => {
    const { user, select, latest } = await openBuilder();
    let form = await select('classify');
    await user.click(within(form).getByRole('button', { name: 'Use the composer' }));
    form = screen.getByRole('region', { name: /^Settings/ });
    const instructions = within(form).getByRole('textbox', { name: 'Instructions' });
    expect(valueOf(instructions)).not.toContain('{{');
    expect(valueOf(instructions)).toContain('[trigger.body.message]');
    const inputs = within(form).getByRole('group', { name: 'Data in Inputs' });
    expect(within(inputs).getAllByRole('listitem')).toHaveLength(2);
    await latest((d) => {
      const prompt = String(node(d, 'classify')?.params?.['prompt']);
      expect(prompt).toMatch(
        /<data tag="[a-z0-9]{12}" from="trigger\.body\.message">\n\{\{trigger\.body\.message\}\}\n<\/data tag="[a-z0-9]{12}">/,
      );
      expect(prompt).toContain('from="trigger.body.order_id"');
    });
    // The fence tag stays the same through later edits.
    let first = '';
    await latest((d) => {
      first =
        /tag="([a-z0-9]{12})"/.exec(String(node(d, 'classify')?.params?.['prompt']))?.[1] ?? '';
      expect(first).not.toBe('');
    });
    await user.type(instructions, ' Be brief.');
    await latest((d) => {
      const prompt = String(node(d, 'classify')?.params?.['prompt']);
      expect(prompt).toContain('Be brief.');
      expect(prompt.match(/tag="([a-z0-9]{12})"/g)?.every((t) => t === `tag="${first}"`)).toBe(
        true,
      );
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    form = screen.getByRole('region', { name: /^Settings/ });
    expect(within(form).getByRole('button', { name: 'Use the composer' })).toBeInTheDocument();
  });

  it('REQ-321: a new Ask AI step builds its prompt, and refuses data in the instructions', async () => {
    const { user, latest, canvas } = await openBuilder();
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Ask AI/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    const form = await screen.findByRole('region', { name: /^Settings/ });
    const instructions = within(form).getByRole('textbox', { name: 'Instructions' });
    await user.type(instructions, 'Tag the order.');
    await user.click(within(form).getByRole('button', { name: 'Add an input…' }));
    const picker = await screen.findByRole('alertdialog', { name: 'Insert data into the inputs' });
    const summary = within(picker)
      .getAllByRole('radio')
      .find((r) => r.getAttribute('value') === 'nodes.classify.output.summary');
    if (summary === undefined) throw new Error('no summary to pick');
    await user.click(summary);
    await user.click(within(picker).getByRole('button', { name: 'Insert' }));
    await latest((d) => {
      const added = d.nodes.find((n) => n.type === 'ai' && n.id !== 'classify');
      expect(String(added?.params?.['prompt'])).toMatch(
        /^Tag the order\.\n\nThe data below[^]*from="nodes\.classify\.output\.summary"/,
      );
    });
    await user.type(instructions, ' {{{{trigger.body.x}}');
    expect(instructions).toHaveAttribute('aria-invalid', 'true');
    expect(instructions).toHaveAccessibleDescription(/Add it as an input instead/);
  });
});
