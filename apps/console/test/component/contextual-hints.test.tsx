// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimProblems, HINTS } from '../../src/copy/copy.js';
import { HINT_SCREENS, showHintsAgain } from '../../src/help/hints.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const ROUTES = {
  'GET /workflows?limit=50': () => json(200, { workflows: [], next_cursor: null }),
  'GET /stats/workflows?hourly=true': () =>
    json(200, { from: '2026-11-28T10:00:00Z', to: '2026-11-29T10:00:00Z', workflows: [] }),
  'GET /runs?limit=50': () => json(200, { runs: [], next_cursor: null }),
};

afterEach(() => {
  vi.restoreAllMocks();
  // Clears what a blocked-storage test left in page memory, even when it failed early.
  act(showHintsAgain);
  window.localStorage.clear();
});

const tip = () => screen.queryByRole('note', { name: 'Tip' });

describe('contextual hints (REQ-367)', () => {
  it('REQ-367: each screen shows its one tip under the heading, with no popup or tour', async () => {
    renderSignedIn({ hash: '#/workflows', routes: ROUTES });
    await pageHeading('Workflows');
    expect(screen.getAllByRole('note', { name: 'Tip' })).toHaveLength(1);
    expect(tip()).toHaveTextContent(`Tip: ${HINTS.workflows}`);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
    window.location.hash = '#/runs';
    await pageHeading('Runs');
    expect(screen.getAllByRole('note', { name: 'Tip' })).toHaveLength(1);
    expect(tip()).toHaveTextContent(HINTS.runs);
    window.location.hash = '#/approvals';
    await pageHeading('Approvals');
    expect(tip()).toHaveTextContent(HINTS.approvals);
  });

  it('REQ-367: the builder has its own tip about moving steps', async () => {
    const wf = workflowFor('wf_support_triage');
    renderSignedIn({
      hash: `#/workflows/${wf.id}/builder`,
      routes: { [`GET /workflows/${wf.id}`]: () => json(200, wf) },
    });
    await screen.findByRole('group', { name: 'Builder canvas' });
    expect(screen.getAllByRole('note', { name: 'Tip' })).toHaveLength(1);
    expect(tip()).toHaveTextContent(HINTS.builder);
  });

  it('REQ-367: the builder shows no tip when the workflow fails to load', async () => {
    renderSignedIn({
      hash: '#/workflows/wf_missing/builder',
      routes: {
        'GET /workflows/wf_missing': () =>
          json(404, { error: { code: 'not_found', message: 'workflow not found' } }),
      },
    });
    await screen.findByRole('alert');
    expect(tip()).toBeNull();
    expect(screen.queryByRole('group', { name: 'Builder canvas' })).toBeNull();
  });

  it('REQ-367: Got it hides the tip for good and puts focus on the heading', async () => {
    const view = renderSignedIn({ hash: '#/runs', routes: ROUTES });
    await pageHeading('Runs');
    const user = userEvent.setup();
    const note = tip();
    if (note === null) throw new Error('no tip');
    await user.click(within(note).getByRole('button', { name: 'Got it' }));
    expect(tip()).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Runs' })).toHaveFocus();
    expect(window.localStorage.getItem('relay.hints.runs')).toBe('dismissed');
    view.unmount();
    // A later visit still has it hidden; other screens keep theirs.
    renderSignedIn({ hash: '#/runs', routes: ROUTES });
    await pageHeading('Runs');
    expect(tip()).toBeNull();
    window.location.hash = '#/workflows';
    await pageHeading('Workflows');
    expect(tip()).toHaveTextContent(HINTS.workflows);
  });

  it('REQ-367: another tab dismissing a tip hides it here too', async () => {
    renderSignedIn({ hash: '#/runs', routes: ROUTES });
    await pageHeading('Runs');
    expect(tip()).not.toBeNull();
    act(() => {
      window.localStorage.setItem('relay.hints.runs', 'dismissed');
      window.dispatchEvent(new StorageEvent('storage', { key: 'relay.hints.runs' }));
    });
    expect(tip()).toBeNull();
  });

  it('REQ-367: when another tab dismisses the tip while Got it has focus, focus goes to the heading', async () => {
    renderSignedIn({ hash: '#/runs', routes: ROUTES });
    await pageHeading('Runs');
    const note = tip();
    if (note === null) throw new Error('no tip');
    act(() => {
      within(note).getByRole('button', { name: 'Got it' }).focus();
    });
    act(() => {
      window.localStorage.setItem('relay.hints.runs', 'dismissed');
      window.dispatchEvent(new StorageEvent('storage', { key: 'relay.hints.runs' }));
    });
    expect(tip()).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Runs' })).toHaveFocus();
  });

  // Runs above covers its own heading; each other screen wires its heading differently.
  const builderWf = workflowFor('wf_support_triage');
  const FOCUS_SCREENS = [
    { name: 'workflows', hash: '#/workflows', title: 'Workflows', routes: ROUTES },
    { name: 'approvals', hash: '#/approvals', title: 'Approvals', routes: ROUTES },
    {
      name: 'builder',
      hash: `#/workflows/${builderWf.id}/builder`,
      title: `Builder: ${builderWf.name}`,
      routes: { [`GET /workflows/${builderWf.id}`]: () => json(200, builderWf) },
    },
  ] as const;

  async function openTip(entry: (typeof FOCUS_SCREENS)[number]): Promise<HTMLElement> {
    renderSignedIn({ hash: entry.hash, routes: entry.routes });
    await pageHeading(entry.title);
    const note = await screen.findByRole('note', { name: 'Tip' });
    expect(note).toHaveTextContent(HINTS[entry.name]);
    return note;
  }

  it.each(FOCUS_SCREENS)(
    'REQ-367: on $name, Got it hides the tip and puts focus on the page heading',
    async (entry) => {
      const note = await openTip(entry);
      await userEvent.setup().click(within(note).getByRole('button', { name: 'Got it' }));
      expect(tip()).toBeNull();
      expect(screen.getByRole('heading', { level: 1, name: entry.title })).toHaveFocus();
      expect(window.localStorage.getItem(`relay.hints.${entry.name}`)).toBe('dismissed');
    },
  );

  it.each(FOCUS_SCREENS)(
    'REQ-367: on $name, another tab dismissing the tip while Got it has focus moves focus to the heading',
    async (entry) => {
      const note = await openTip(entry);
      act(() => {
        within(note).getByRole('button', { name: 'Got it' }).focus();
      });
      act(() => {
        window.localStorage.setItem(`relay.hints.${entry.name}`, 'dismissed');
        window.dispatchEvent(new StorageEvent('storage', { key: `relay.hints.${entry.name}` }));
      });
      expect(tip()).toBeNull();
      expect(screen.getByRole('heading', { level: 1, name: entry.title })).toHaveFocus();
    },
  );

  it('REQ-367: a viewer gets no builder tip about moving steps; other screens keep theirs', async () => {
    const wf = workflowFor('wf_support_triage');
    renderSignedIn({
      hash: `#/workflows/${wf.id}/builder`,
      routes: {
        ...ROUTES,
        'GET /auth/session': () => json(200, { ...TEST_SESSION, workspace_role: 'viewer' }),
        [`GET /workflows/${wf.id}`]: () => json(200, wf),
      },
    });
    await screen.findByRole('group', { name: 'Builder canvas' });
    expect(tip()).toBeNull();
    window.location.hash = '#/runs';
    await pageHeading('Runs');
    expect(tip()).toHaveTextContent(HINTS.runs);
  });

  it('REQ-367: with storage full, Got it still hides the tip for this page', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    renderSignedIn({ hash: '#/workflows', routes: ROUTES });
    await pageHeading('Workflows');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Got it' }));
    expect(tip()).toBeNull();
  });

  it('REQ-367: with storage blocked, Got it hides the tip and Show tips again brings it back', async () => {
    // Block only the tip keys; the session and motion stores read storage too.
    const store = window.localStorage;
    const realGet = store.getItem.bind(store);
    const realSet = store.setItem.bind(store);
    const realRemove = store.removeItem.bind(store);
    const guard = (key: string): void => {
      if (key.startsWith('relay.hints.')) throw new DOMException('blocked', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => {
      guard(key);
      return realGet(key);
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      guard(key);
      realSet(key, value);
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation((key) => {
      guard(key);
      realRemove(key);
    });
    renderSignedIn({ hash: '#/workflows', routes: ROUTES });
    await pageHeading('Workflows');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Got it' }));
    expect(tip()).toBeNull();
    act(showHintsAgain);
    expect(tip()).toHaveTextContent(HINTS.workflows);
  });

  it('REQ-367: Help > Show tips again brings every tip back and says so', async () => {
    for (const screenName of HINT_SCREENS) {
      window.localStorage.setItem(`relay.hints.${screenName}`, 'dismissed');
    }
    renderSignedIn({ hash: '#/workflows', routes: ROUTES });
    await pageHeading('Workflows');
    expect(tip()).toBeNull();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Help' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Show tips again' }));
    await waitFor(() => {
      expect(tip()).toHaveTextContent(HINTS.workflows);
    });
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      'Tips will show again on each page.',
    );
    expect(HINT_SCREENS.map((s) => window.localStorage.getItem(`relay.hints.${s}`))).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it('REQ-367: the tips pass the voice check and a token tab never shows one', async () => {
    const problems = Object.entries(HINTS).flatMap(([key, text]) =>
      claimProblems(text).map((why) => `${key}: ${why}`),
    );
    expect(problems).toEqual([]);
    renderConsole({
      hash: '#/runs',
      routes: { 'GET /runs': () => json(200, { runs: [], next_cursor: null }) },
    });
    // The token tab's own runs page has drawn, and it has no tip.
    await pageHeading('Runs');
    expect(tip()).toBeNull();
  });
});
