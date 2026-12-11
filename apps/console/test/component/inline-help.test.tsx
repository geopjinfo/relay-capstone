// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { GLOSSARY } from '../../src/copy/copy.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

const WORKFLOWS = {
  'GET /workflows?limit=50': () => json(200, { workflows: [], next_cursor: null }),
  'GET /stats/workflows?hourly=true': () =>
    json(200, { from: '2026-11-28T10:00:00Z', to: '2026-11-29T10:00:00Z', workflows: [] }),
};

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

async function openWorkflows() {
  const view = renderSignedIn({ hash: '#/workflows', routes: WORKFLOWS });
  await pageHeading('Workflows');
  return { ...view, user: userEvent.setup() };
}

async function openHelpMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Help' }));
  return screen.findByRole('menu');
}

describe('inline help and glossary (REQ-364)', () => {
  it('REQ-364: a "?" beside the heading explains the concept with an example, by keyboard', async () => {
    const { user } = await openWorkflows();
    // The heading keeps its name: the "?" sits beside it, not inside it.
    expect(screen.getByRole('heading', { level: 1, name: 'Workflows' })).toBeInTheDocument();
    const help = screen.getByRole('button', { name: 'What is “Workflow”?' });
    help.focus();
    await user.keyboard('{Enter}');
    const popup = await screen.findByRole('dialog', { name: 'Workflow' });
    expect(popup).toHaveTextContent(
      'A set of steps that run in order each time something starts it.',
    );
    expect(popup).toHaveTextContent(
      'For example: Support triage reads a new ticket, sorts it and routes it to the right team.',
    );
    // The page itself is checked on its own below; this one is about the popup's contents.
    expect(await axeViolations(popup)).toEqual([]);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Workflow' })).toBeNull();
    });
    expect(help).toHaveFocus();
  });

  it('REQ-364: the page with its "?" and Help button has no axe violations', async () => {
    await openWorkflows();
    await screen.findByRole('button', { name: 'Help' });
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-364: the runs and approvals pages explain their concept too', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs?limit=50': () => json(200, { runs: [], next_cursor: null }) },
    });
    await pageHeading('Runs');
    expect(screen.getByRole('button', { name: 'What is “Run”?' })).toBeInTheDocument();
    window.location.hash = '#/approvals';
    await pageHeading('Approvals');
    expect(screen.getByRole('button', { name: 'What is “Approval”?' })).toBeInTheDocument();
  });

  it('REQ-364: the developer term shows in the Developer view only', async () => {
    const { user, unmount } = await openWorkflows();
    await user.click(screen.getByRole('button', { name: 'What is “Workflow”?' }));
    expect(await screen.findByRole('dialog', { name: 'Workflow' })).toHaveTextContent(
      'In the API: definition',
    );
    unmount();
    window.localStorage.setItem('relay.appearance.view', 'simple');
    const simple = await openWorkflows();
    await simple.user.click(screen.getByRole('button', { name: 'What is “Workflow”?' }));
    const popup = await screen.findByRole('dialog', { name: 'Workflow' });
    expect(popup).toHaveTextContent('For example:');
    expect(popup).not.toHaveTextContent('In the API');
  });

  it('REQ-364: the Help menu lists every glossary term, and Close goes back to Help', async () => {
    const { user } = await openWorkflows();
    const menu = await openHelpMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Glossary' }));
    const dialog = await screen.findByRole('dialog', { name: 'Glossary' });
    const terms = within(dialog)
      .getAllByRole('term')
      .map((t) => t.textContent);
    expect(terms).toEqual(GLOSSARY.map((g) => g.term));
    for (const g of GLOSSARY) expect(dialog).toHaveTextContent(g.example);
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Help' })).toHaveFocus();
    });
  });

  it('REQ-364: the Help menu opens the keyboard shortcuts and links the API reference and README', async () => {
    const { user } = await openWorkflows();
    let menu = await openHelpMenu(user);
    const api = within(menu).getByRole('menuitem', { name: /^API reference/ });
    expect(api).toHaveAttribute('href', '/docs');
    expect(api).toHaveAttribute('target', '_blank');
    const readme = within(menu).getByRole('menuitem', { name: /^How Relay works/ });
    expect(readme).toHaveAttribute(
      'href',
      'https://github.com/geopjinfo/relay-capstone/blob/main/README.md',
    );
    expect(readme).toHaveAttribute('target', '_blank');
    await user.keyboard('{Escape}');
    menu = await openHelpMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Keyboard shortcuts' }));
    expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    // The menu item is gone by now, so closing puts focus back on Help.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Help' })).toHaveFocus();
    });
  });

  it('REQ-364: a token tab has no Help menu', async () => {
    renderConsole({ hash: '#/workflows', routes: { 'GET /workflows': () => json(200, []) } });
    await pageHeading('Workflows');
    expect(screen.queryByRole('button', { name: 'Help' })).toBeNull();
  });
});
