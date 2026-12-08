// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RedactedDefinition, VersionDetail, VersionList, WorkflowDiff } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const WF = 'wf_expense_approval';
const NOW = workflowFor(WF);
const V2 = NOW.definition;
// Version 1: no auto_ok step (the No way ended), and the finance gate asked differently.
const V1: RedactedDefinition = {
  ...V2,
  nodes: V2.nodes
    .filter((n) => n.id !== 'auto_ok')
    .map((n) =>
      n.id === 'is_large'
        ? { ...n, on_false: null }
        : n.id === 'finance_gate'
          ? { ...n, params: { ...n.params, message: 'Old wording' } }
          : n,
    ),
};

const history: VersionList = {
  workflow_id: WF,
  published_version: 2,
  draft_changed: false,
  versions: [
    { version: 2, created_at: '2026-11-30T10:00:00.000Z', serving: true, git: null },
    { version: 1, created_at: '2026-11-29T10:00:00.000Z', serving: false, git: null },
  ],
  next_before: null,
};

const DIFF: WorkflowDiff = {
  workflow_id: WF,
  from: 1,
  to: 2,
  changes: [{ path: ['nodes', 'auto_ok'], kind: 'added', after: {} }],
};

const detail = (version: number, definition: RedactedDefinition): VersionDetail => ({
  version,
  created_at: '2026-11-29T10:00:00.000Z',
  serving: version === 2,
  git: null,
  workflow_id: WF,
  definition,
});

function routes(extra: Record<string, Responder> = {}): Record<string, Responder> {
  return {
    [`GET /workflows/${WF}`]: () => json(200, NOW),
    [`GET /stats/workflows?workflowId=${WF}`]: () =>
      json(200, {
        from: '2026-11-30T12:00:00.000Z',
        to: '2026-12-01T12:00:00.000Z',
        workflows: [],
      }),
    [`GET /workflows/${WF}/versions`]: () => json(200, history),
    [`GET /workflows/${WF}/diff?from=1&to=2`]: () => json(200, DIFF),
    [`GET /workflows/${WF}/diff?from=2&to=1`]: () =>
      json(200, {
        ...DIFF,
        from: 2,
        to: 1,
        changes: [{ path: ['nodes', 'auto_ok'], kind: 'removed', before: {} }],
      }),
    [`GET /workflows/${WF}/versions/1`]: () => json(200, detail(1, V1)),
    [`GET /workflows/${WF}/versions/2`]: () => json(200, detail(2, V2)),
    [`GET /audit-events?targetType=workflow&targetId=${WF}`]: () =>
      json(200, { events: [], next_cursor: null }),
    ...extra,
  };
}

async function openCompare() {
  const view = renderSignedIn({ hash: `#/workflows/${WF}`, routes: routes() });
  await pageHeading(NOW.name);
  await screen.findByRole('list', { name: 'Changes' });
  return { ...view, user: userEvent.setup() };
}

// A ghost's card id carries a prefix, so a card matches its step id with or without it.
const card = (graph: HTMLElement, id: string): HTMLElement => {
  const found = [...graph.querySelectorAll('.react-flow__node')].find((el) => {
    const at = el.getAttribute('data-id') ?? '';
    return at === id || at === `\u0000ghost:${id}`;
  });
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
};
const diffOf = (graph: HTMLElement, id: string): string | null =>
  card(graph, id).querySelector('[data-kind]')?.getAttribute('data-diff') ?? null;

describe('version diff on the graph (REQ-325)', () => {
  it('REQ-325: Show on the graph draws both versions with added, changed and removed marks in words', async () => {
    const { user, calls, container } = await openCompare();
    // Nothing is read for the graph until it is asked for.
    expect(calls.some((c) => c.path.startsWith(`/workflows/${WF}/versions/`))).toBe(false);
    const toggle = screen.getByRole('button', { name: 'Show on the graph' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const graph = await screen.findByRole('group', { name: 'Version changes graph' });
    await waitFor(() => {
      expect(diffOf(graph, 'auto_ok')).toBe('added');
    });
    expect(card(graph, 'auto_ok')).toHaveTextContent('Added');
    expect(diffOf(graph, 'finance_gate')).toBe('changed');
    expect(card(graph, 'finance_gate')).toHaveTextContent('Changed');
    expect(diffOf(graph, 'is_large')).toBeNull();
    expect(
      screen.getByText(
        'From version 1 to version 2: 1 step added, 1 step changed, 0 steps removed; 1 way between steps added, 0 ways removed.',
      ),
    ).toBeVisible();
    expect(
      within(screen.getByRole('list', { name: 'Legend' })).getAllByRole('listitem'),
    ).toHaveLength(3);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-325: comparing the other way draws the step as a removed ghost with a dashed way in', async () => {
    const { user } = await openCompare();
    await user.selectOptions(screen.getByRole('combobox', { name: 'From' }), '2');
    await user.selectOptions(screen.getByRole('combobox', { name: 'To' }), '1');
    await user.click(await screen.findByRole('button', { name: 'Show on the graph' }));
    const graph = await screen.findByRole('group', { name: 'Version changes graph' });
    await waitFor(() => {
      expect(diffOf(graph, 'auto_ok')).toBe('removed');
    });
    expect(card(graph, 'auto_ok')).toHaveAccessibleName(/, removed$/);
    expect(graph.querySelector('.graph-edge-removed')).not.toBeNull();
  });

  it('REQ-325: a version that can’t be read shows its error and the list of changes stays', async () => {
    const view = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes({
        [`GET /workflows/${WF}/versions/1`]: () =>
          json(404, { error: { code: 'not_found', message: 'no such version' } }),
      }),
    });
    await pageHeading(NOW.name);
    await screen.findByRole('list', { name: 'Changes' });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show on the graph' }));
    expect(await screen.findByText(/no such version/)).toBeVisible();
    expect(screen.getByRole('list', { name: 'Changes' })).toBeVisible();
    expect(view.calls.some((c) => c.path === `/workflows/${WF}/versions/1`)).toBe(true);
  });

  it('REQ-325: the draft compares as the workflow’s own definition, and closing the view removes the graph', async () => {
    const draft: typeof V2 = {
      ...V2,
      nodes: V2.nodes.map((n) =>
        n.id === 'auto_ok' ? { ...n, params: { ...n.params, message: 'Draft words' } } : n,
      ),
    };
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: routes({
        [`GET /workflows/${WF}`]: () => json(200, { ...NOW, status: 'draft', definition: draft }),
        [`GET /workflows/${WF}/versions`]: () => json(200, { ...history, draft_changed: true }),
        [`GET /workflows/${WF}/diff?from=2&to=draft`]: () =>
          json(200, {
            ...DIFF,
            from: 2,
            to: 'draft',
            changes: [{ path: ['nodes', 'auto_ok', 'params', 'message'], kind: 'changed' }],
          }),
      }),
    });
    await pageHeading(NOW.name);
    await screen.findByText('1 change from version 2 to draft.');
    const user = userEvent.setup();
    const toggle = screen.getByRole('button', { name: 'Show on the graph' });
    await user.click(toggle);
    const graph = await screen.findByRole('group', { name: 'Version changes graph' });
    await waitFor(() => {
      expect(diffOf(graph, 'auto_ok')).toBe('changed');
    });
    // Only the version is read; the draft is the workflow the page already has.
    expect(
      calls.filter((c) => c.path.startsWith(`/workflows/${WF}/versions/`)).map((c) => c.path),
    ).toEqual([`/workflows/${WF}/versions/2`]);
    // The page's own graph and this one each describe their cards with their own ids.
    const described = [...document.querySelectorAll('[aria-describedby]')].flatMap(
      (el) => el.getAttribute('aria-describedby')?.split(' ') ?? [],
    );
    for (const id of new Set(described)) {
      expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
    }
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('group', { name: 'Version changes graph' })).toBeNull();
  });
});
