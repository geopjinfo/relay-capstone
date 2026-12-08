// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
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

async function openBuilder(workflow = workflowFor(WF)) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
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

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}
const node = (d: WorkflowDefinition, id: string) => d.nodes.find((n) => n.id === id);
const valueOf = (el: HTMLElement): string =>
  el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : '';
const keysOf = (schema: unknown): string[] => {
  const props: unknown =
    typeof schema === 'object' && schema !== null ? Reflect.get(schema, 'properties') : undefined;
  return typeof props === 'object' && props !== null ? Object.keys(props) : [];
};

describe('Ask AI composer', () => {
  it('REQ-321: a hand-written prompt keeps its field, and the seed schema opens as answer fields', async () => {
    const { select } = await openBuilder();
    const form = await select('classify');
    expect(valueOf(within(form).getByRole('textbox', { name: 'Instructions' }))).toContain(
      '{{trigger.body.message}}',
    );
    expect(within(form).getByRole('button', { name: 'Use the composer' })).toBeInTheDocument();
    // Opening a step it didn't write changes nothing.
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    expect(
      within(form)
        .getAllByRole('group', { name: /^Answer: / })
        .map((g) => g.querySelector('legend')?.textContent),
    ).toEqual(['Answer: category', 'Answer: priority', 'Answer: summary']);
    expect(within(form).getByRole('list', { name: 'Choices for category' })).toBeInTheDocument();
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

  it('REQ-321: renaming an answer moves the condition that reads it and the card chips, as one undo step', async () => {
    const { user, select, latest, canvas } = await openBuilder();
    const form = await select('classify');
    const category = within(form).getByRole('group', { name: 'Answer: category' });
    const key = within(category).getByRole('textbox', { name: 'Key' });
    await user.clear(key);
    await user.type(key, 'Kind');
    await user.tab();
    expect(key).toHaveAttribute('aria-invalid', 'true');
    await user.clear(key);
    await user.type(key, 'kind{Enter}');
    expect(document.activeElement).toBe(
      within(within(form).getByRole('group', { name: 'Answer: kind' })).getByRole('textbox', {
        name: 'Key',
      }),
    );
    await latest((d) => {
      expect(node(d, 'route')?.params?.['left']).toBe('{{nodes.classify.output.kind}}');
      expect(keysOf(node(d, 'classify')?.params?.['output_schema'])).toEqual([
        'kind',
        'priority',
        'summary',
      ]);
    });
    // One Undo takes back the schema and the condition together. The check of that definition
    // is cached from the start, so the screen shows it rather than a new check call.
    const chips = within(card(canvas, 'classify')).getByRole('list', { name: 'Answers' });
    expect(
      within(chips)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['kind', 'priority', 'summary']);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(
      within(screen.getByRole('region', { name: /^Settings/ })).getByRole('group', {
        name: 'Answer: category',
      }),
    ).toBeInTheDocument();
    const route = await select('route', 'Left');
    expect(within(route).getByRole('textbox', { name: 'Left' })).toHaveValue(
      '{{nodes.classify.output.category}}',
    );
  });

  it('REQ-321: renaming a choice keeps the branch that compares with it', async () => {
    const { user, select, latest } = await openBuilder();
    const form = await select('classify');
    const choices = within(form).getByRole('list', { name: 'Choices for category' });
    const first = within(choices).getByRole('textbox', { name: 'Choice 1' });
    await user.clear(first);
    await user.type(first, 'money_back');
    await user.tab();
    await latest((d) => {
      expect(node(d, 'route')?.params?.['right']).toBe('money_back');
    });
    // The row stays, so focus moves on to its meaning rather than back to the page.
    expect(within(choices).getByRole('textbox', { name: 'What money_back means' })).toHaveFocus();
    // The choice and the branch that compares with it come back together.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    const route = await select('route', 'Compare with');
    expect(within(route).getByRole('combobox', { name: 'Compare with' })).toHaveDisplayValue(
      'refund_request',
    );
  });

  it('REQ-321: a bound that leaves the answer invalid says why and keeps the last good schema', async () => {
    const { user, latest, canvas } = await openBuilder();
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Ask AI/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    const form = await screen.findByRole('region', { name: /^Settings/ });
    await user.click(within(form).getByRole('button', { name: 'Add an answer' }));
    const answer = within(form).getByRole('group', { name: 'Answer: answer' });
    await user.selectOptions(within(answer).getByRole('combobox', { name: 'Kind' }), 'integer');
    await user.type(within(answer).getByRole('textbox', { name: 'Smallest' }), '-5');
    await user.type(within(answer).getByRole('textbox', { name: 'Largest' }), '-9');
    expect(within(answer).getByText('The smallest can’t be over the largest.')).toBeInTheDocument();
    // A rename moves references, so it waits until every answer is valid, and says so.
    const key = within(answer).getByRole('textbox', { name: 'Key' });
    await user.type(key, 's{Enter}');
    expect(key).toHaveAccessibleDescription('Fix the problems on the answers first, then rename.');
    await latest((d) => {
      const added = d.nodes.find((n) => n.type === 'ai' && n.id !== 'classify');
      expect(added?.params?.['output_schema']).toEqual({
        type: 'object',
        properties: { answer: { type: 'integer', minimum: -5 } },
        required: ['answer'],
        additionalProperties: false,
      });
    });
  });

  it('REQ-321: a new Ask AI step builds its prompt and answers, and refuses data in the instructions', async () => {
    const { user, latest, canvas } = await openBuilder();
    await user.click(within(canvas).getByRole('button', { name: 'Add a step: classify to route' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(dialog).getByRole('radio', { name: /Ask AI/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    const form = await screen.findByRole('region', { name: /^Settings/ });
    expect(within(form).getByText('Add an answer.')).toBeInTheDocument();
    const instructions = within(form).getByRole('textbox', { name: 'Instructions' });
    await user.type(instructions, 'Tag the order.');
    await user.click(within(form).getByRole('button', { name: 'Add an answer' }));
    const kind = within(within(form).getByRole('group', { name: 'Answer: answer' })).getByRole(
      'combobox',
      { name: 'Kind' },
    );
    await user.selectOptions(kind, 'choice');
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
      expect(added?.params?.['output_schema']).toEqual({
        type: 'object',
        properties: { answer: { type: 'string', enum: ['yes', 'no'] } },
        required: ['answer'],
        additionalProperties: false,
      });
    });
    await user.type(instructions, ' {{{{trigger.body.x}}');
    expect(instructions).toHaveAttribute('aria-invalid', 'true');
    expect(instructions).toHaveAccessibleDescription(/Add it as an input instead/);
  });

  it('REQ-282: a saved prompt reference shows read-only, and nothing in the form can replace it', async () => {
    const seed = workflowFor(WF);
    const ref = { $prompt: 'a'.repeat(64) };
    const saved = {
      ...seed,
      definition: {
        ...seed.definition,
        nodes: seed.definition.nodes.map((n) =>
          n.id === 'classify' ? { ...n, params: { ...n.params, prompt: ref } } : n,
        ),
      },
    };
    const { select, latest } = await openBuilder(saved);
    const form = await select('classify', 'What to ask');
    expect(within(form).getByText(/saved prompt/)).toHaveTextContent('aaaaaaaaaaaa');
    expect(within(form).queryByRole('textbox', { name: 'Instructions' })).toBeNull();
    expect(within(form).queryByRole('button', { name: 'Use the composer' })).toBeNull();
    expect(within(form).queryByRole('button', { name: /Add an input/ })).toBeNull();
    // The answer fields still edit the schema; the reference stays as it was.
    expect(within(form).getAllByRole('group', { name: /^Answer: / })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    await latest((d) => {
      expect(node(d, 'classify')?.params?.['prompt']).toEqual(ref);
    });
    expect(await axeViolations(form)).toEqual([]);
  });

  it('REQ-321: a schema answer fields cannot show stays raw JSON until the author starts over', async () => {
    const seed = workflowFor(WF);
    const titled = {
      ...seed,
      definition: {
        ...seed.definition,
        nodes: seed.definition.nodes.map((n) =>
          n.id === 'classify'
            ? { ...n, params: { ...n.params, output_schema: { type: 'object', title: 'Triage' } } }
            : n,
        ),
      },
    };
    const { user, select, latest } = await openBuilder(titled);
    let form = await select('classify');
    expect(valueOf(within(form).getByRole('textbox', { name: 'Answers' }))).toContain(
      '"title": "Triage"',
    );
    expect(within(form).queryByRole('group', { name: /^Answer: / })).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Start over with answer fields' }));
    form = screen.getByRole('region', { name: /^Settings/ });
    expect(within(form).getByRole('group', { name: 'Answer: answer' })).toBeInTheDocument();
    await latest((d) => {
      expect(node(d, 'classify')?.params?.['output_schema']).toEqual({
        type: 'object',
        properties: { answer: { type: 'string' } },
        required: ['answer'],
        additionalProperties: false,
      });
    });
  });
});
