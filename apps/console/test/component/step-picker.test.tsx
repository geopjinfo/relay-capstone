// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StepPalette, type PaletteStep } from '../../src/builder/step-palette.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const STEPS: readonly PaletteStep[] = [
  { type: 'ai', name: 'Ask AI', description: 'Classify or draft', category: 'ai' },
  { type: 'condition', name: 'If', description: 'Branch on a value', category: 'condition' },
  { type: 'delay', name: 'Wait', description: 'Pause the run', category: 'wait' },
  { type: 'notify', name: 'notify', description: 'Send a message', category: null },
];

function renderPicker(onPick = vi.fn()) {
  const view = render(
    <StepPalette
      open
      where="The new step goes first."
      steps={STEPS}
      notice={null}
      returnFocus
      onPick={onPick}
      onCancel={vi.fn()}
    />,
  );
  const dialog = screen.getByRole('alertdialog', { name: 'Add a step' });
  return { ...view, dialog, onPick, user: userEvent.setup() };
}

const radios = (dialog: HTMLElement) =>
  within(dialog)
    .getAllByRole('radio')
    .map((r) => r.getAttribute('value'));

describe('step picker', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('REQ-513: the category filter narrows the list and offers only categories present', async () => {
    const { dialog, user } = renderPicker();
    const category = within(dialog).getByRole('combobox', { name: 'Category' });
    expect(
      within(category)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All categories', 'AI', 'Condition', 'Wait', 'Other']);
    await user.selectOptions(category, 'Wait');
    expect(radios(dialog)).toEqual(['delay']);
    await user.selectOptions(category, 'Other');
    expect(radios(dialog)).toEqual(['notify']);
    // Search and category combine.
    await user.selectOptions(category, 'All categories');
    await user.type(within(dialog).getByRole('searchbox', { name: 'Filter steps' }), 'branch');
    expect(radios(dialog)).toEqual(['condition']);
  });

  it('REQ-513: recent steps come first, newest first, and only ones the catalog still has', () => {
    window.localStorage.setItem(
      'relay.builder.recent-steps',
      JSON.stringify(['delay', 'gone', 'ai']),
    );
    const { dialog } = renderPicker();
    const recent = within(dialog).getByRole('group', { name: 'Recent' });
    expect(
      within(recent)
        .getAllByRole('radio')
        .map((r) => r.getAttribute('value')),
    ).toEqual(['delay', 'ai']);
    const all = within(dialog).getByRole('group', { name: 'Steps' });
    expect(
      within(all)
        .getAllByRole('radio')
        .map((r) => r.getAttribute('value')),
    ).toEqual(['condition', 'notify']);
  });

  it('REQ-513: picking a step remembers it as the most recent', async () => {
    const { dialog, onPick, user } = renderPicker();
    await user.click(within(dialog).getByRole('radio', { name: /If/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add step' }));
    expect(onPick).toHaveBeenCalledWith('condition');
    expect(JSON.parse(window.localStorage.getItem('relay.builder.recent-steps') ?? '[]')).toEqual([
      'condition',
    ]);
  });

  it('REQ-513: by keyboard, Down moves from search into the list and Enter adds the step', async () => {
    const { dialog, onPick, user } = renderPicker();
    const search = within(dialog).getByRole('searchbox', { name: 'Filter steps' });
    await waitFor(() => {
      expect(search).toHaveFocus();
    });
    await user.keyboard('{ArrowDown}');
    expect(within(dialog).getByRole('radio', { name: /Ask AI/ })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledWith('ai');
  });

  it('REQ-513: Enter in search adds the only match, and does nothing while several match', async () => {
    const { dialog, onPick, user } = renderPicker();
    const search = within(dialog).getByRole('searchbox', { name: 'Filter steps' });
    await user.type(search, 'a{Enter}');
    expect(onPick).not.toHaveBeenCalled();
    // A picked step the filter then hides can't be added.
    await user.clear(search);
    await user.click(within(dialog).getByRole('radio', { name: /If/ }));
    await user.type(search, 'pause');
    expect(within(dialog).getByRole('button', { name: 'Add step' })).toBeDisabled();
    await user.type(search, '{Enter}');
    expect(onPick).toHaveBeenCalledWith('delay');
  });

  it('REQ-513: the picker passes axe with recent steps and a category chosen', async () => {
    window.localStorage.setItem('relay.builder.recent-steps', JSON.stringify(['ai']));
    const { dialog, user } = renderPicker();
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Category' }), 'AI');
    // The dialog itself: Base UI hides the page with aria-hidden, which axe flags in jsdom.
    expect(await axeViolations(dialog)).toEqual([]);
  });

  it('REQ-513: "+" after the last step opens the picker, and Escape returns focus to it', async () => {
    renderSignedIn({
      hash: '#/workflows/wf_runaway/builder',
      routes: {
        'GET /workflows/wf_runaway': () => json(200, workflowFor('wf_runaway')),
        'GET /catalog': () => json(200, { nodes: [] }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('check_order');
    const user = userEvent.setup();
    const plus = within(canvas).getByRole('button', { name: 'Add a step: done to the end' });
    await user.click(plus);
    await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(plus).toHaveFocus();
    });
  });
});
