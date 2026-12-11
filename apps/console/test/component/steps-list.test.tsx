// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { definitionOf } from '../support/definitions.js';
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
    { type: 'delay', description: null, ui: ui('Wait', 'wait') },
    { type: 'notify', description: 'Send a message', ui: null },
  ],
};

async function openBuilder(workflow = workflowFor(WF), first = 'classify') {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflow),
      'GET /catalog': () => json(200, CATALOG),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  const pane = screen.getByRole('region', { name: 'Steps' });
  await within(pane).findByText(first, { selector: '[data-step-row] code' });
  return { ...view, canvas, pane, user: userEvent.setup() };
}

const rowsOf = (pane: HTMLElement) => [...pane.querySelectorAll<HTMLElement>('[data-step-row]')];
const row = (pane: HTMLElement, id: string): HTMLElement => {
  const found = rowsOf(pane).find((b) => within(b).queryByText(id, { selector: 'code' }));
  if (found === undefined) throw new Error(`no row ${id}`);
  return found;
};
const card = (canvas: HTMLElement, id: string) => canvas.querySelector(`[data-id="${id}"]`);
const status = () => screen.getByRole('status');

describe('Steps list editor (REQ-317)', () => {
  it('REQ-317: lists every step in run order with its category, what it does and where it goes', async () => {
    const { pane, container } = await openBuilder();
    expect(rowsOf(pane).map((b) => b.querySelector('code')?.textContent)).toEqual([
      'classify',
      'route',
      'refund_gate',
      'issue_refund',
      'notify_customer',
      'notify_support',
    ]);
    expect(row(pane, 'classify')).toHaveTextContent('AI');
    expect(row(pane, 'route')).toHaveAccessibleDescription(
      /Yes: refund_gate, No: notify_support\.$/,
    );
    expect(row(pane, 'notify_support')).toHaveAccessibleDescription(/Then: End\.$/);
    expect(within(pane).getByText('If yes:')).toBeInTheDocument();
    expect(within(pane).getByText('If no:')).toBeInTheDocument();
    expect(within(pane).getByText('Webhook trigger')).toBeInTheDocument();
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-317: selecting a row selects its card, and selecting a card presses its row', async () => {
    const { pane, canvas, user } = await openBuilder();
    await user.click(row(pane, 'route'));
    expect(row(pane, 'route')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: 'Step route' })).toBeInTheDocument();
    await waitFor(() => {
      expect(card(canvas, 'route')).toHaveClass('selected');
    });
    expect(status()).toHaveTextContent('Selected route.');
    const other = card(canvas, 'classify');
    if (!(other instanceof HTMLElement)) throw new Error('no card');
    other.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(row(pane, 'classify')).toHaveAttribute('aria-pressed', 'true');
    });
    expect(row(pane, 'route')).toHaveAttribute('aria-pressed', 'false');
  });

  it('REQ-317: a row hidden in a collapsed branch on the canvas stays selected from the list', async () => {
    const { pane, canvas, user } = await openBuilder();
    await user.click(row(pane, 'classify'));
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await waitFor(() => {
      expect(card(canvas, 'refund_gate')).toBeNull();
    });
    await user.click(row(pane, 'refund_gate'));
    expect(row(pane, 'refund_gate')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: 'Step refund_gate' })).toBeInTheDocument();
    row(pane, 'classify').focus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await waitFor(() => {
      expect(card(canvas, 'classify')).toHaveClass('selected');
    });
    expect(screen.getByRole('heading', { name: '2 steps selected' })).toBeInTheDocument();
    expect(row(pane, 'refund_gate')).toHaveAttribute('aria-pressed', 'true');
  });

  it('REQ-317: Shift-clicking a card adds it to a hidden branch selection', async () => {
    const { pane, canvas, user } = await openBuilder();
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await waitFor(() => {
      expect(card(canvas, 'refund_gate')).toBeNull();
    });
    await user.click(row(pane, 'refund_gate'));
    const classify = card(canvas, 'classify');
    if (!(classify instanceof HTMLElement)) throw new Error('no classify card');
    await user.keyboard('{Shift>}');
    fireEvent.click(classify, { button: 0, shiftKey: true });
    await user.keyboard('{/Shift}');
    await waitFor(() => {
      expect(row(pane, 'classify')).toHaveAttribute('aria-pressed', 'true');
    });
    expect(row(pane, 'refund_gate')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: '2 steps selected' })).toBeInTheDocument();
  });

  it('REQ-317: a plain click on a card replaces a hidden branch selection', async () => {
    const { pane, canvas, user } = await openBuilder();
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await waitFor(() => {
      expect(card(canvas, 'refund_gate')).toBeNull();
    });
    await user.click(row(pane, 'refund_gate'));
    const classify = card(canvas, 'classify');
    if (!(classify instanceof HTMLElement)) throw new Error('no classify card');
    fireEvent.click(classify, { button: 0 });
    await waitFor(() => {
      expect(row(pane, 'classify')).toHaveAttribute('aria-pressed', 'true');
    });
    expect(row(pane, 'refund_gate')).toHaveAttribute('aria-pressed', 'false');
  });

  it('REQ-317: clicking the empty canvas clears a hidden-only branch selection', async () => {
    const { pane, canvas, user } = await openBuilder();
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await waitFor(() => {
      expect(card(canvas, 'refund_gate')).toBeNull();
    });
    await user.click(row(pane, 'refund_gate'));
    expect(row(pane, 'refund_gate')).toHaveAttribute('aria-pressed', 'true');
    const paneEl = canvas.querySelector('.react-flow__pane');
    if (!(paneEl instanceof HTMLElement)) throw new Error('no canvas pane');
    fireEvent.click(paneEl, { button: 0 });
    await waitFor(() => {
      expect(row(pane, 'refund_gate')).toHaveAttribute('aria-pressed', 'false');
    });
    expect(screen.getByRole('heading', { name: 'No step selected' })).toBeInTheDocument();
  });

  it('REQ-317: keys move between rows, Shift+Enter adds to the selection and Escape clears it', async () => {
    const { pane, user } = await openBuilder();
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    row(pane, 'classify').focus();
    await user.keyboard('{Enter}{ArrowDown}');
    expect(row(pane, 'route')).toHaveFocus();
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(screen.getByRole('heading', { name: '2 steps selected' })).toBeInTheDocument();
    expect(status()).toHaveTextContent('Selected classify, route.');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(row(pane, 'route')).toHaveAttribute('aria-pressed', 'false');
    await user.keyboard('{End}');
    expect(row(pane, 'notify_support')).toHaveFocus();
    await user.keyboard('{Home}{ArrowUp}');
    expect(row(pane, 'classify')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('heading', { name: 'No step selected' })).toBeInTheDocument();
    expect(status()).toHaveTextContent('No step selected.');
  });

  it('REQ-317: each row opens the step picker on each way out, and the trigger on the start', async () => {
    const { pane, canvas, user } = await openBuilder();
    await user.click(within(pane).getByRole('button', { name: 'Add step on No of route' }));
    let dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    expect(
      within(dialog).getByText('The new step goes after route, on its No branch.'),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: /Wait/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    await waitFor(() => {
      expect(card(canvas, 'delay')).not.toBeNull();
    });
    expect(row(pane, 'route')).toHaveAccessibleDescription(/No: delay\./);
    await user.click(within(pane).getByRole('button', { name: 'Add a step at the start' }));
    dialog = await screen.findByRole('alertdialog', { name: 'Add a step' });
    expect(
      within(dialog).getByText('The new step goes first, right after the trigger.'),
    ).toBeInTheDocument();
  });

  it('REQ-317: Delete deletes the selection, asks for a branch on a condition, and Ctrl+Z undoes', async () => {
    const { pane, user } = await openBuilder();
    row(pane, 'notify_customer').focus();
    await user.keyboard('{Enter}{Delete}');
    await waitFor(() => {
      expect(rowsOf(pane)).toHaveLength(5);
    });
    expect(status()).toHaveTextContent('Deleted notify_customer.');
    row(pane, 'classify').focus();
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => {
      expect(rowsOf(pane)).toHaveLength(6);
    });
    // Undoing an insert leaves its id selected with no step behind it: Delete then does nothing.
    await user.click(within(pane).getByRole('button', { name: 'Add step after classify' }));
    const picker = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.click(within(picker).getByRole('radio', { name: /Wait/ }));
    await user.click(within(picker).getByRole('button', { name: 'Add step' }));
    await waitFor(() => {
      expect(rowsOf(pane)).toHaveLength(7);
    });
    row(pane, 'classify').focus();
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => {
      expect(rowsOf(pane)).toHaveLength(6);
    });
    await user.keyboard('{Delete}');
    expect(row(pane, 'classify')).toHaveFocus();
    expect(status()).toHaveTextContent('Undo done.');
    row(pane, 'route').focus();
    await user.keyboard('{Enter}{Backspace}');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete step' });
    expect(within(dialog).getByRole('radio', { name: 'Keep the Yes branch' })).toBeChecked();
  });

  it('REQ-317: steps the trigger never reaches follow under Never runs; a repeated id is flagged', async () => {
    const base = workflowFor(WF);
    const def = definitionOf([
      ['first', 'notify', null],
      ['orphan', 'notify', null],
      ['first', 'notify', null],
    ]);
    const definition = { ...base.definition, entry: def.entry, nodes: def.nodes };
    const { pane } = await openBuilder({ ...base, definition }, 'first');
    expect(within(pane).getByRole('heading', { name: 'Never runs' })).toBeInTheDocument();
    expect(rowsOf(pane)).toHaveLength(2);
    expect(within(pane).getByText(/repeats an id another step has/)).toBeInTheDocument();
  });

  it('REQ-317: under 768 px the list comes first and the canvas waits behind a button', async () => {
    const { pane, canvas, user } = await openBuilder();
    const holder = canvas.parentElement;
    expect(holder).toHaveClass('hidden', 'md:block');
    expect(pane.parentElement).toHaveClass('order-first');
    const toggle = screen.getByRole('button', { name: 'Show the canvas' });
    expect(toggle).toHaveClass('md:hidden');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(holder).not.toHaveClass('hidden');
    expect(screen.getByRole('button', { name: 'Hide the canvas' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('REQ-317: every target in the pane is at least 24 px, nothing is sticky, and the keys are listed', async () => {
    const { pane } = await openBuilder();
    for (const el of pane.querySelectorAll('button, summary')) {
      expect(el).toHaveClass('min-h-6', 'min-w-6');
    }
    expect(pane.querySelector('.sticky, .fixed')).toBeNull();
    const keys = within(pane).getByText('Keys');
    expect(keys.tagName).toBe('SUMMARY');
    expect(within(pane).getByText('Shift+Enter')).toBeInTheDocument();
    expect(within(pane).getByText('Delete the selection')).toBeInTheDocument();
  });
});
