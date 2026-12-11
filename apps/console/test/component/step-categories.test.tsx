// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CATEGORIES, CategoryMark } from '../../src/builder/categories.js';
import { StepPalette } from '../../src/builder/step-palette.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const ui = (name: string, category: string) => ({
  name,
  description: `${name} step`,
  icon: 'box',
  category,
  fields: {},
});
const CATALOG = {
  nodes: [
    { type: 'ai', description: null, ui: ui('Ask AI', 'ai') },
    { type: 'condition', description: null, ui: ui('If', 'condition') },
    { type: 'approval', description: null, ui: ui('Ask for approval', 'approval') },
    { type: 'order_action', description: null, ui: ui('Order action', 'app') },
    { type: 'notify', description: 'Send a message', ui: null },
  ],
};

const EXPECTED = [
  ['trigger', 'Trigger', 'zap'],
  ['ai', 'AI', 'sparkles'],
  ['condition', 'Condition', 'git-branch'],
  ['approval', 'Approval', 'user-check'],
  ['app', 'App or API', 'plug'],
  ['code', 'Code', 'braces'],
  ['wait', 'Wait', 'hourglass'],
  ['end', 'End', 'flag'],
] as const;

async function openBuilder() {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, CATALOG),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, canvas };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const iconOf = (el: Element): string | undefined =>
  [...(el.querySelector('svg')?.classList ?? [])].find(
    (c) => c.startsWith('lucide-') && c !== 'lucide-icon',
  );

describe('step categories (REQ-510)', () => {
  it('REQ-510: eight categories in the contract order, each with an icon and a label', () => {
    expect(CATEGORIES.map((c) => c.id)).toEqual(EXPECTED.map(([id]) => id));
    for (const [id, label, icon] of EXPECTED) {
      const { container, unmount } = render(<CategoryMark category={id} />);
      const mark = container.firstElementChild;
      if (mark === null) throw new Error(`no mark for ${id}`);
      expect(mark).toHaveAttribute('data-category', id);
      // Colour is never the only signal: the icon and the words come with the hue.
      expect(mark).toHaveTextContent(label);
      expect(iconOf(mark)).toBe(`lucide-${icon}`);
      expect(mark.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      unmount();
    }
  });

  it('REQ-510: the builder has a legend of all eight categories, in the Steps pane (REQ-317)', async () => {
    const { container } = await openBuilder();
    const pane = screen.getByRole('region', { name: 'Steps' });
    const legend = await within(pane).findByRole('region', { name: 'Step categories' });
    const items = within(legend).getAllByRole('listitem');
    expect(
      items.map((li) => li.querySelector('[data-category]')?.getAttribute('data-category')),
    ).toEqual(EXPECTED.map(([id]) => id));
    expect(items[1]).toHaveTextContent(/AI/);
    expect(items.every((li) => iconOf(li) !== undefined)).toBe(true);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-510: each step card in the builder shows its category, and the trigger its icon', async () => {
    const { canvas } = await openBuilder();
    const classify = await within(card(canvas, 'classify')).findByText('AI');
    expect(classify.closest('[data-category]')).toHaveAttribute('data-category', 'ai');
    expect(within(card(canvas, 'route')).getByText('Condition')).toBeInTheDocument();
    expect(within(card(canvas, 'issue_refund')).getByText('App or API')).toBeInTheDocument();
    // The words on the card are in its accessible name (WCAG 2.5.3).
    expect(card(canvas, 'issue_refund')).toHaveAccessibleName(/order_action step, App or API,/);
    // A type with no overlay has no category to show.
    expect(card(canvas, 'notify_support').querySelector('[data-category]')).toBeNull();
    const trigger = canvas.querySelector('.graph-card[data-kind="trigger"]');
    if (trigger === null) throw new Error('no trigger card');
    expect(trigger.querySelector('[data-category="trigger"]')).not.toBeNull();
    expect(trigger).toHaveTextContent('Trigger');
  });

  it('REQ-510: builder cards and Steps rows lead with the category tile, as the app preview draws them (D-2356)', async () => {
    const { canvas } = await openBuilder();
    const head = (await within(card(canvas, 'classify')).findByText('AI')).closest(
      '[data-category]',
    );
    if (head === null) throw new Error('no card head');
    // The tile carries the hue and the icon; the words beside it keep the hue from standing alone.
    const tile = head.firstElementChild;
    expect(tile).toHaveAttribute('aria-hidden', 'true');
    expect(tile).toHaveClass('bg-cat-ai-bg');
    expect(iconOf(tile ?? head)).toBe('lucide-sparkles');
    expect(within(card(canvas, 'classify')).getByText('AI')).toHaveClass('text-cat-ai-fg');
    expect(within(card(canvas, 'classify')).getByText('classify')).toHaveClass('font-mono');
    const pane = screen.getByRole('region', { name: 'Steps' });
    const row = pane.querySelector('[data-step-row="0"]');
    if (row === null) throw new Error('no first Steps row');
    expect(row.firstElementChild).toHaveClass('bg-cat-ai-bg');
    expect(row).toHaveTextContent(/^AI.*classify/);
  });

  it('REQ-510: the read-only graph view shows no categories and reads no catalog', async () => {
    const catalog = vi.fn(() => json(200, CATALOG));
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
        'GET /catalog': catalog,
      },
    });
    const graph = await screen.findByRole('group', { name: 'Workflow graph' });
    await within(graph).findByText('refund_gate');
    expect(graph.querySelector('[data-category]')).toBeNull();
    expect(catalog).not.toHaveBeenCalled();
  });

  it('REQ-510: each row of the step picker shows its category, Other for no overlay', () => {
    render(
      <StepPalette
        open
        where="The new step goes first."
        steps={[
          { type: 'ai', name: 'Ask AI', description: 'Classify', category: 'ai' },
          { type: 'notify', name: 'notify', description: 'Send', category: null },
        ]}
        notice={null}
        returnFocus
        onPick={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const dialog = screen.getByRole('alertdialog', { name: 'Add a step' });
    const ai = within(dialog)
      .getByRole('radio', { name: /Ask AI/ })
      .closest('label');
    const notify = within(dialog)
      .getByRole('radio', { name: /notify/ })
      .closest('label');
    expect(ai?.querySelector('[data-category="ai"]')).toHaveTextContent('AI');
    expect(notify?.querySelector('[data-category="other"]')).toHaveTextContent('Other');
  });
});
