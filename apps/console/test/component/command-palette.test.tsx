// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Run, RunList } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

const runs = ['run_a', 'run_b', 'run_c'].map((id) =>
  runOf('wf_expense_approval', { run_id: id, status: 'succeeded' }),
);
const page = (list: Run[]): RunList => ({ runs: list.map(summaryOf), next_cursor: null });
const runsRoute = { 'GET /runs': () => json(200, page(runs)) };

/** Opens the palette and waits for focus to land in its search: Base UI moves it a frame later. */
async function openPalette(
  user: ReturnType<typeof userEvent.setup>,
  keys = '{Control>}k{/Control}',
): Promise<HTMLElement> {
  await user.keyboard(keys);
  const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
  const search = within(dialog).getByRole('combobox', { name: 'Command' });
  await waitFor(() => {
    expect(search).toHaveFocus();
  });
  return dialog;
}

const runLink = (id: string) => screen.getByRole('link', { name: new RegExp(`^${id}`) });

describe('command palette and shortcuts (REQ-254)', () => {
  it('REQ-254: Ctrl+K opens the palette with focus in its search, and Enter on a match goes there', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/workflows', routes: runsRoute });
    await pageHeading('Workflows');
    const dialog = await openPalette(user);
    await user.keyboard('runs');
    const options = within(dialog).getAllByRole('option');
    expect(options[0]).toHaveTextContent('Go to Runs');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await pageHeading('Runs');
    expect(window.location.hash).toBe('#/runs');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('REQ-254: arrows move the choice, every typed word must match, and no match says so', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/workflows' });
    await pageHeading('Workflows');
    const dialog = await openPalette(user, '{Meta>}k{/Meta}');
    await user.keyboard('settings keys');
    expect(
      within(dialog)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Settings: API keys']);
    await user.clear(within(dialog).getByRole('combobox'));
    await user.keyboard('go to');
    await user.keyboard('{ArrowDown}');
    expect(within(dialog).getByRole('option', { name: /Go to Workflows/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.keyboard('zzz');
    expect(within(dialog).queryAllByRole('option')).toHaveLength(0);
    expect(within(dialog).getByRole('status')).toHaveTextContent('No command matches.');
    expect(await axeViolations(dialog)).toEqual([]);
  });

  it('REQ-254: Escape closes the palette and focus goes back where it was', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs', routes: runsRoute });
    await pageHeading('Runs');
    await screen.findByRole('table');
    const link = runLink('run_b');
    link.focus();
    await openPalette(user);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(link).toHaveFocus();
  });

  it('REQ-254: the palette switches the view like Shift+D', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/workflows' });
    await pageHeading('Workflows');
    await openPalette(user);
    await user.keyboard('simple{Enter}');
    expect(document.documentElement).toHaveAttribute('data-view', 'simple');
    expect(window.localStorage.getItem('relay.appearance.view')).toBe('simple');
  });

  it('REQ-254: G then a letter jumps to that nav page, and G alone does nothing after the wait', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/workflows', routes: runsRoute });
    await pageHeading('Workflows');
    await user.keyboard('gr');
    await pageHeading('Runs');
    expect(window.location.hash).toBe('#/runs');
    await user.keyboard('ga');
    await pageHeading('Approvals');
    // A letter with no G before it is not a jump.
    await user.keyboard('w');
    expect(window.location.hash).toBe('#/approvals');
  });

  it('REQ-254: J and K move focus down and up the list rows and stop at the ends', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs', routes: runsRoute });
    await pageHeading('Runs');
    await screen.findByRole('table');
    await user.keyboard('j');
    expect(runLink('run_a')).toHaveFocus();
    await user.keyboard('jj');
    expect(runLink('run_c')).toHaveFocus();
    await user.keyboard('j');
    expect(runLink('run_c')).toHaveFocus();
    await user.keyboard('k');
    expect(runLink('run_b')).toHaveFocus();
  });

  it('REQ-254: J on a page with no list says so politely', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/settings/appearance' });
    await screen.findByLabelText('View');
    await user.keyboard('j');
    expect(
      await screen.findByText('No list on this page', { selector: '[aria-live] *, [aria-live]' }),
    ).toBeInTheDocument();
  });

  it('REQ-254: single-key shortcuts never fire while typing in a field', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs', routes: runsRoute });
    await pageHeading('Runs');
    const search = screen.getByRole('textbox', { name: 'Run ID starts with' });
    await user.click(search);
    await user.keyboard('gw?j');
    expect(search).toHaveFocus();
    expect(window.location.hash).toMatch(/^#\/runs/);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('REQ-254: ? lists the shortcuts, with a G key for each nav page', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/workflows' });
    await pageHeading('Workflows');
    await user.keyboard('?');
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(within(dialog).getByText('G then R')).toBeInTheDocument();
    expect(within(dialog).getByText('Go to Audit log')).toBeInTheDocument();
    expect(within(dialog).getByText('Ctrl K or ⌘ K')).toBeInTheDocument();
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('REQ-254: a token tab keeps v1 keys: no palette, no jumps', async () => {
    const user = userEvent.setup();
    renderConsole({
      hash: '#/workflows',
      routes: { 'GET /workflows': () => json(200, { workflows: [] }) },
    });
    await screen.findByRole('heading', { level: 1, name: 'Workflows' });
    await user.keyboard('{Control>}k{/Control}?gr');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/workflows');
  });
});
