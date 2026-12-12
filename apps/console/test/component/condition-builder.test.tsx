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
  required: string[] = [],
): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties: props, required, additionalProperties: false },
    templatable,
    output_schema: null,
    output_schema_param: outputParam,
    ui: { name: type, description: '.', icon: 'box', category: 'app', fields },
  };
}

const OPS = ['equals', 'not_equals', 'greater_than', 'less_than', 'contains'];
const NODES: CatalogNode[] = [
  entry(
    'ai',
    { prompt: { type: 'string' }, output_schema: { type: 'object' } },
    ['prompt'],
    { prompt: { label: 'Instructions' }, output_schema: { label: 'Answers', widget: 'json' } },
    'output_schema',
  ),
  entry(
    'condition',
    { left: { type: 'string' }, op: { type: 'string', enum: OPS }, right: { type: 'string' } },
    ['left', 'right'],
    {
      left: { label: 'Value' },
      op: {
        label: 'Comparison',
        widget: 'select',
        option_labels: {
          equals: 'is',
          not_equals: 'is not',
          greater_than: 'is more than',
          less_than: 'is less than',
          contains: 'contains',
        },
      },
      right: { label: 'Compare with' },
    },
    null,
    ['left', 'op', 'right'],
  ),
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
  const route = async () => {
    const found = canvas.querySelector('[data-id="route"]');
    if (!(found instanceof HTMLElement)) throw new Error('no route card');
    found.focus();
    await user.keyboard('{Enter}');
    const form = await screen.findByRole('region', { name: /^Settings/ });
    await within(form).findByRole('heading', { name: 'If' });
    return form;
  };
  const latest = async (check: (d: WorkflowDefinition) => void) => {
    await waitFor(
      () => {
        const sent = view.calls.filter((c) => c.path === '/workflows/validate').at(-1)?.body;
        const parsed: unknown = JSON.parse(sent ?? 'null');
        if (typeof parsed !== 'object' || parsed === null) throw new Error('nothing checked yet');
        check({ ...workflowFor(WF).definition, ...parsed });
      },
      { timeout: 3_000 },
    );
  };
  return { user, route, latest, canvas };
}

const right = (d: WorkflowDefinition) => d.nodes.find((n) => n.id === 'route')?.params?.['right'];

describe('condition builder', () => {
  it('REQ-320: a condition reads as a sentence with worded comparisons and the answer’s choices', async () => {
    const { route } = await openBuilder();
    const form = await route();
    expect(within(form).getByRole('textbox', { name: 'Value' })).toHaveValue(
      '{{nodes.classify.output.category}}',
    );
    const op = within(form).getByRole('combobox', { name: 'Comparison' });
    expect(
      within(op)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Pick one', 'is', 'is not', 'is more than', 'is less than', 'contains']);
    const choice = within(form).getByRole('combobox', { name: 'Compare with' });
    expect(choice).toHaveDisplayValue('refund_request');
    expect(
      within(choice)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['refund_request', 'complaint', 'question', 'Other value…']);
    expect(within(form).queryByRole('textbox', { name: 'Other value' })).toBeNull();
    expect(await axeViolations(form)).toEqual([]);
  });

  it('REQ-320: picking a choice sets the right side, and Other value takes free text', async () => {
    const { user, route, latest } = await openBuilder();
    const form = await route();
    const choice = within(form).getByRole('combobox', { name: 'Compare with' });
    await user.selectOptions(choice, 'complaint');
    await latest((d) => {
      expect(right(d)).toBe('complaint');
    });
    await user.selectOptions(choice, 'Other value…');
    const other = within(form).getByRole('textbox', { name: 'Other value' });
    await user.clear(other);
    await user.type(other, 'escalation');
    await latest((d) => {
      expect(right(d)).toBe('escalation');
    });
    expect(choice).toHaveDisplayValue('Other value…');
  });

  it('REQ-320: a numeric comparison on words is warned about inline', async () => {
    const { user, route } = await openBuilder();
    const form = await route();
    expect(within(form).queryByText(/needs two numbers/)).toBeNull();
    await user.selectOptions(
      within(form).getByRole('combobox', { name: 'Comparison' }),
      'greater_than',
    );
    // A live region, so the warning is read out when the comparison changes.
    expect(within(form).getByRole('status')).toHaveTextContent(
      'the value: it is one of "refund_request", "complaint", "question", none a number; compare with: "refund_request" isn\'t a number',
    );
  });

  it('REQ-320: named branches show their names on the canvas', async () => {
    const { user, route, canvas } = await openBuilder();
    const form = await route();
    await user.type(within(form).getByRole('textbox', { name: 'Name for Yes' }), 'Refund');
    await user.type(within(form).getByRole('textbox', { name: 'Name for No' }), 'Anything else');
    await waitFor(() => {
      expect(within(canvas).getByText('Refund')).toBeInTheDocument();
    });
    expect(within(canvas).getByText('Anything else')).toBeInTheDocument();
    expect(
      within(canvas).getByRole('button', {
        name: /^Add a step: route to refund_gate, Yes \(Refund\)/,
      }),
    ).toBeInTheDocument();
  });

  it('REQ-320: adding an AND condition chains a new step and shows the group with its step cost', async () => {
    const { user, route, latest } = await openBuilder();
    const form = await route();
    expect(within(form).queryByRole('heading', { name: /group/ })).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Add an AND condition' }));
    await latest((d) => {
      expect(d.nodes.find((n) => n.id === 'route')?.on_true).toBe('condition');
      expect(d.nodes.find((n) => n.id === 'condition')).toMatchObject({
        on_true: 'refund_gate',
        on_false: 'notify_support',
      });
    });
    const added = await screen.findByRole('region', { name: /^Settings/ });
    const group = await within(added).findByRole('region', { name: 'AND group' });
    expect(group).toHaveTextContent('Yes only when all of route, condition hold.');
    expect(group).toHaveTextContent(
      'A run spends 1 to 2 steps here, of the 50 it may take (max_steps).',
    );
    // A group takes only more of its own kind.
    expect(within(group).queryByRole('button', { name: 'Add an OR condition' })).toBeNull();
    expect(await axeViolations(added)).toEqual([]);
  });

  const routeNode = (d: WorkflowDefinition) => d.nodes.find((n) => n.id === 'route');
  const addAnd = async (user: ReturnType<typeof userEvent.setup>) => {
    const form = await screen.findByRole('region', { name: /^Settings/ });
    await user.click(within(form).getByRole('button', { name: 'Add an AND condition' }));
    const added = await screen.findByRole('region', { name: /^Settings/ });
    await within(added).findByRole('region', { name: /group$/ });
    return added;
  };

  it('REQ-320: the AND/OR switch rewires the group in one edit that Undo takes back', async () => {
    const { user, route, latest } = await openBuilder();
    await route();
    const added = await addAnd(user);
    const kind = within(added).getByRole('group', { name: 'Group kind' });
    expect(within(kind).getByRole('button', { name: 'All must pass (AND)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(within(kind).getByRole('button', { name: 'Any can pass (OR)' }));
    await latest((d) => {
      // Passing still leads to the refund gate and failing to support; only the join changed.
      expect(routeNode(d)).toMatchObject({ on_true: 'refund_gate', on_false: 'condition' });
      expect(d.nodes.find((n) => n.id === 'condition')).toMatchObject({
        on_true: 'refund_gate',
        on_false: 'notify_support',
      });
    });
    expect(await within(added).findByRole('region', { name: 'OR group' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Undo/ }));
    await latest((d) => {
      expect(routeNode(d)).toMatchObject({ on_true: 'condition', on_false: 'notify_support' });
    });
    expect(await within(added).findByRole('region', { name: 'AND group' })).toBeInTheDocument();
  });

  it('REQ-320: Remove from group cuts the step out, says so, and Undo puts it back', async () => {
    const { user, route, latest } = await openBuilder();
    await route();
    const added = await addAnd(user);
    await user.click(within(added).getByRole('button', { name: 'Remove from group' }));
    await latest((d) => {
      expect(routeNode(d)?.on_true).toBe('refund_gate');
      expect(d.nodes.find((n) => n.id === 'condition')).toMatchObject({
        on_true: 'refund_gate',
        on_false: 'notify_support',
      });
    });
    expect(await screen.findByText(/^This condition left its AND group\.\s*$/)).toBeInTheDocument();
    expect(within(added).queryByRole('region', { name: /group$/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Undo/ }));
    await latest((d) => {
      expect(routeNode(d)?.on_true).toBe('condition');
    });
  });

  it('REQ-320: an edit that shrinks the selected condition’s group announces its new size', async () => {
    const { user, route } = await openBuilder();
    await route();
    await addAnd(user);
    await addAnd(user);
    const form = await route();
    expect(within(form).getByRole('region', { name: 'AND group' })).toHaveTextContent(
      'route, condition, condition_2',
    );
    await user.click(screen.getByRole('button', { name: /^Undo/ }));
    expect(
      await screen.findByText(/^The AND group now has 2 conditions\.\s*$/),
    ).toBeInTheDocument();
  });

  it('REQ-320: adding an OR condition selects the new step, and one Undo takes the add back', async () => {
    const { user, route, latest, canvas } = await openBuilder();
    const form = await route();
    await user.click(within(form).getByRole('button', { name: 'Add an OR condition' }));
    expect(await screen.findByRole('heading', { name: 'Step condition' })).toBeInTheDocument();
    const group = await screen.findByRole('region', { name: 'OR group' });
    expect(group).toHaveTextContent('Yes only when any of route, condition hold.');
    await latest((d) => {
      expect(d.nodes.find((n) => n.id === 'route')?.on_false).toBe('condition');
    });
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="condition"]')).not.toBeNull();
    });
    // The definition before the add was checked at load, so Undo reads the cached check and
    // sends nothing new; the canvas shows the step and its links are gone.
    await user.click(screen.getByRole('button', { name: /^Undo/ }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="condition"]')).toBeNull();
    });
    expect(
      within(canvas).getByRole('button', { name: /^Add a step: route to notify_support, No\b/ }),
    ).toBeInTheDocument();
  });

  it('REQ-518: a branch name typed in one go is one undo step, and undo takes it off the canvas', async () => {
    const { user, route, canvas } = await openBuilder();
    const form = await route();
    await user.type(within(form).getByRole('textbox', { name: 'Name for Yes' }), 'Refund');
    await within(canvas).findByText('Refund');
    await user.click(screen.getByRole('button', { name: /^Undo/ }));
    await waitFor(() => {
      expect(within(canvas).queryByText('Refund')).toBeNull();
    });
    expect(within(form).getByRole('textbox', { name: 'Name for Yes' })).toHaveValue('');
    await user.click(screen.getByRole('button', { name: /^Redo/ }));
    expect(await within(canvas).findByText('Refund')).toBeInTheDocument();
  });
});
