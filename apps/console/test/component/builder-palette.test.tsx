// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const CATALOG = {
  nodes: [
    { type: 'delay', description: null, ui: { name: 'Wait', description: 'Pause the run' } },
    { type: 'notify', description: 'Send a message', ui: null },
  ],
};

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
  return { ...view, canvas, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

async function selectCard(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  target.focus();
  await user.keyboard('{Enter}');
}

async function openPalette(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('{Control>}k{/Control}');
  const dialog = await screen.findByRole('dialog', { name: 'Builder palette' });
  const search = within(dialog).getByRole('combobox', { name: 'Search builder actions and steps' });
  await waitFor(() => {
    expect(search).toHaveFocus();
  });
  return { dialog, search };
}

describe('builder palette and shortcuts (REQ-514)', () => {
  it('REQ-514: Ctrl+K in the builder adds a step after the selection', async () => {
    const { canvas, user } = await openBuilder();
    await selectCard(user, card(canvas, 'classify'));
    const { dialog } = await openPalette(user);
    // The builder's palette, not the console's page list.
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
    expect(within(dialog).getByRole('option', { name: /Add Wait/ })).toHaveTextContent(
      'after classify',
    );
    await user.keyboard('wait{Enter}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Builder palette' })).toBeNull();
    });
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="delay"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Step delay' })).toHaveFocus();
    });
  });

  it('REQ-514: with nothing selected a step goes first, and builder actions run from it', async () => {
    const { canvas, user } = await openBuilder();
    card(canvas, 'classify').focus();
    const palette = await openPalette(user);
    // Nothing done yet, so there is nothing to undo, and nothing selected to delete.
    expect(within(palette.dialog).queryByRole('option', { name: /^Undo/ })).toBeNull();
    expect(within(palette.dialog).queryByRole('option', { name: /^Delete/ })).toBeNull();
    expect(within(palette.dialog).getByRole('option', { name: /Add Wait/ })).toHaveTextContent(
      'at the start',
    );
    await user.keyboard('add wait{Enter}');
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="delay"]')).not.toBeNull();
    });
    card(canvas, 'classify').focus();
    await openPalette(user);
    await user.keyboard('undo{Enter}');
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="delay"]')).toBeNull();
    });
    // Focus went back where the palette was opened.
    expect(card(canvas, 'classify')).toHaveFocus();
    await openPalette(user);
    await user.keyboard('redo{Enter}');
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="delay"]')).not.toBeNull();
    });
  });

  it('REQ-514: Ctrl+K and ? reach the builder from a branch fold button on a card', async () => {
    const { canvas, user } = await openBuilder();
    const fold = within(canvas).getAllByRole('button', { name: /^Collapse/ })[0];
    if (fold === undefined) throw new Error('no fold button');
    fold.focus();
    await openPalette(user);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(fold).toHaveFocus();
    });
    await user.keyboard('?');
    expect(await screen.findByRole('dialog', { name: 'Builder shortcuts' })).toBeInTheDocument();
  });

  it('REQ-514: Ctrl+K works from a Steps row, and not inside the step picker', async () => {
    const { user } = await openBuilder();
    const row = document.querySelector('[data-step-row]');
    if (!(row instanceof HTMLElement)) throw new Error('no step row');
    row.focus();
    await openPalette(user);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Builder palette' })).toBeNull();
    });
    expect(row).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Add a step at the start' }));
    const picker = await screen.findByRole('alertdialog', { name: 'Add a step' });
    await user.keyboard('{Control>}k{/Control}');
    expect(screen.queryByRole('dialog', { name: 'Builder palette' })).toBeNull();
    expect(picker).toBeInTheDocument();
  });

  it('REQ-514: Ctrl+K works from a settings field too, and Escape returns there', async () => {
    const { canvas, user } = await openBuilder();
    await selectCard(user, card(canvas, 'refund_gate'));
    const name = await screen.findByRole('textbox', { name: 'Name' });
    name.focus();
    const { dialog } = await openPalette(user);
    expect(await axeViolations(dialog)).toEqual([]);
    // Modal: the rest of the page is marked inert while it is open, so focus stays inside.
    expect(name.closest('[inert], [aria-hidden="true"], [data-base-ui-inert]')).not.toBeNull();
    expect(dialog.closest('[inert], [aria-hidden="true"], [data-base-ui-inert]')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Builder palette' })).toBeNull();
    });
    expect(name).toHaveFocus();
  });

  it('REQ-514: ? lists the builder keys only from the canvas or the Steps list, never a field', async () => {
    const { canvas, user } = await openBuilder();
    card(canvas, 'classify').focus();
    await user.keyboard('?');
    const help = await screen.findByRole('dialog', { name: 'Builder shortcuts' });
    expect(help).toHaveTextContent('Open the builder palette');
    expect(await axeViolations(help)).toEqual([]);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Builder shortcuts' })).toBeNull();
    });

    const row = document.querySelector('[data-step-row]');
    if (!(row instanceof HTMLElement)) throw new Error('no step row');
    row.focus();
    await user.keyboard('?');
    expect(await screen.findByRole('dialog', { name: 'Builder shortcuts' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Builder shortcuts' })).toBeNull();
    });

    // Elsewhere on the page, ? is the console's own list.
    screen.getByRole('button', { name: 'Publish…' }).focus();
    await user.keyboard('?');
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Builder shortcuts' })).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    await selectCard(user, card(canvas, 'refund_gate'));
    const name = await screen.findByRole('textbox', { name: 'Name' });
    await user.type(name, 'Why?');
    expect(name).toHaveValue('Why?');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('REQ-514: the palette lists the shortcuts too, and Delete runs from it', async () => {
    const { canvas, user } = await openBuilder();
    await selectCard(user, card(canvas, 'notify_support'));
    const { dialog } = await openPalette(user);
    expect(
      within(dialog).getByRole('option', { name: /Delete the selected step/ }),
    ).toBeInTheDocument();
    await user.keyboard('shortcuts{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Builder shortcuts' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    card(canvas, 'notify_support').focus();
    await openPalette(user);
    await user.keyboard('delete{Enter}');
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="notify_support"]')).toBeNull();
    });
  });
});
