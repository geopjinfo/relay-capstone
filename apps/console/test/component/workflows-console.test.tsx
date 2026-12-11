// @vitest-environment jsdom
import { allowRunEventStream } from '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  VersionList,
  WorkflowDiff,
  WorkflowPage,
  WorkflowStats,
  WorkflowStatsRow,
} from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { SEEDS, summaryFor, workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-12-01T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const WF = 'wf_expense_approval';
const LIST = '/workflows?limit=50';
// The list asks for runs per hour too (D-2363).
const ALL_STATS = '/stats/workflows?hourly=true';
const ONE_STATS = `/stats/workflows?workflowId=${WF}`;
const VERSIONS = `/workflows/${WF}/versions`;

const zero = {
  queued: 0,
  running: 0,
  waiting_approval: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
};

function statsRow(workflowId: string, over: Partial<WorkflowStatsRow> = {}): WorkflowStatsRow {
  return {
    workflow_id: workflowId,
    runs: { total: 10, by_status: { ...zero, succeeded: 7, failed: 2, running: 1 } },
    success_rate: 7 / 9,
    duration_ms: { p50: 1500, p95: 4200 },
    last_run_at: '2026-12-01T11:55:00.000Z',
    ...over,
  };
}

const stats = (rows: WorkflowStatsRow[]): WorkflowStats => ({
  from: '2026-11-30T12:00:00.000Z',
  to: '2026-12-01T12:00:00.000Z',
  workflows: rows,
});

const page = (ids: string[], next: string | null = null): WorkflowPage => ({
  workflows: ids.map((id) => summaryFor(id)),
  next_cursor: next,
});

const paths = (calls: Recorded[]) => calls.map((c) => `${c.method} ${c.path}`);

describe('v2 workflows list (signed in)', () => {
  const seedIds = SEEDS.map((s) => s.id);

  it('REQ-250: lists workflows with their last 24 hours: runs, failed, success, p50 and last run', async () => {
    allowRunEventStream();
    const { calls } = renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds)),
        [`GET ${ALL_STATS}`]: () => json(200, stats([statsRow(WF)])),
      },
    });
    const table = await screen.findByRole('table', { name: /Workflows, newest first/ });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(seedIds.length);
    const row = rows[seedIds.indexOf(WF)];
    if (!row) throw new Error('missing row');
    const name = workflowFor(WF).name;
    expect(within(row).getByRole('link', { name })).toHaveAttribute('href', `#/workflows/${WF}`);
    await within(row).findByRole('link', { name: `10 runs of ${WF} in 24 hours` });
    expect(within(row).getByRole('link', { name: `10 runs of ${WF} in 24 hours` })).toHaveAttribute(
      'href',
      `#/runs?workflowId=${WF}&range=24h`,
    );
    expect(within(row).getByRole('link', { name: `2 failed runs of ${WF}` })).toHaveAttribute(
      'href',
      `#/runs?workflowId=${WF}&range=24h&status=failed`,
    );
    expect(row).toHaveTextContent('77.8%');
    expect(row).toHaveTextContent('1.5 s');
    expect(within(row).getByRole('time')).toHaveAttribute('dateTime', '2026-12-01T11:55:00.000Z');

    // A workflow with no run in the window: zero runs, dashes and "none in 24 h".
    const quiet = rows[seedIds.indexOf('wf_runaway')];
    if (!quiet) throw new Error('missing row');
    expect(
      within(quiet).getByRole('link', { name: '0 runs of wf_runaway in 24 hours' }),
    ).toBeVisible();
    expect(quiet).toHaveTextContent('none in 24 h');
    expect(within(quiet).queryByRole('link', { name: /failed/ })).toBeNull();

    const sent = paths(calls).filter((p) => !p.includes('/auth/') && !p.includes('/ops/'));
    expect(sent.filter((p) => p === 'GET /events')).toEqual(['GET /events']);
    expect(sent.filter((p) => p !== 'GET /events')).toEqual([`GET ${LIST}`, `GET ${ALL_STATS}`]);
  });

  it('REQ-250: a row with runs per hour draws 24 bars, an hour with a failure in the danger ink', async () => {
    allowRunEventStream();
    const total = Array.from({ length: 24 }, (_, i) => (i % 6 === 0 ? 0 : i));
    const failed = total.map((_, i) => (i === 20 ? 2 : 0));
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds)),
        [`GET ${ALL_STATS}`]: () =>
          json(200, stats([Object.assign(statsRow(WF), { hourly: { total, failed } })])),
      },
    });
    const link = await screen.findByRole('link', { name: `10 runs of ${WF} in 24 hours` });
    const cell = link.closest('td');
    const bars = cell?.querySelector('svg[data-hour-bars]');
    if (!bars) throw new Error('no bars');
    expect(bars).toHaveAttribute('aria-hidden', 'true');
    const rects = [...bars.querySelectorAll('rect')];
    expect(rects).toHaveLength(24);
    expect(rects[20]).toHaveClass('fill-danger-solid');
    expect(rects[0]).toHaveClass('fill-border');
    // The busiest hour fills the strip.
    expect(rects[23]).toHaveAttribute('height', '16');
    // A row without hours, or an api without the field, draws no strip.
    const quiet = screen.getByRole('link', { name: '0 runs of wf_runaway in 24 hours' });
    expect(quiet.closest('td')?.querySelector('svg[data-hour-bars]')).toBeNull();
  });

  it('REQ-250: the list reads as the app preview: count eyebrow, two actions, one titled panel', async () => {
    allowRunEventStream();
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds)),
        [`GET ${ALL_STATS}`]: () => json(200, stats([statsRow(WF)])),
      },
    });
    const table = await screen.findByRole('table', { name: /Workflows, newest first/ });
    const header = document.getElementById('workflows-title')?.closest('[data-page-header]');
    if (!(header instanceof HTMLElement)) throw new Error('no page header');
    const published = SEEDS.filter((s) => summaryFor(s.id).status === 'published').length;
    expect(header.querySelector('[data-eyebrow]')).toHaveTextContent(
      `${String(seedIds.length)} workflows · ${String(published)} published`,
    );
    expect(within(header).getByRole('link', { name: 'From a template' })).toHaveAttribute(
      'href',
      '#/templates',
    );
    expect(within(header).getByRole('link', { name: 'New workflow' })).toHaveAttribute(
      'href',
      '#/new',
    );
    const panel = screen.getByRole('region', { name: 'Matching workflows' });
    expect(panel).toContainElement(table);
    expect(within(panel).getByText(`${String(seedIds.length)} shown`)).toBeVisible();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-250: Load more reads the next page from its cursor', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds.slice(0, 2), 'cur_2')),
        [`GET ${LIST}&cursor=cur_2`]: () => json(200, page(seedIds.slice(2))),
        [`GET ${ALL_STATS}`]: () => json(200, stats([])),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => {
      expect(screen.getAllByRole('row')).toHaveLength(seedIds.length + 1);
    });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(paths(calls)).toContain(`GET ${LIST}&cursor=cur_2`);
  });

  it('REQ-250: a stats failure blanks the 24-hour columns and says so; the list still works', async () => {
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds)),
        [`GET ${ALL_STATS}`]: () => apiError(500, 'internal_error', 'stats broke'),
      },
    });
    expect(await screen.findByText(/24-hour stats couldn.t load/)).toBeVisible();
    expect(screen.getAllByRole('row')).toHaveLength(seedIds.length + 1);
    expect(screen.queryByRole('link', { name: /runs of .* in 24 hours/ })).toBeNull();
  });

  it('REQ-250: a failed Load more shows its error beside the button and keeps the rows', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds.slice(0, 2), 'cur_2')),
        [`GET ${LIST}&cursor=cur_2`]: () => apiError(500, 'internal_error', 'page broke'),
        [`GET ${ALL_STATS}`]: () => json(200, stats([])),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(/page broke/)).toBeVisible();
    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
  });

  it('REQ-250: a stats poll that fails after a good one blanks the columns rather than show old numbers', async () => {
    let fail = false;
    const { queryClient } = renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds)),
        [`GET ${ALL_STATS}`]: () =>
          fail ? apiError(503, 'database_unavailable', 'down') : json(200, stats([statsRow(WF)])),
      },
    });
    await screen.findByRole('link', { name: `10 runs of ${WF} in 24 hours` });
    fail = true;
    await queryClient.refetchQueries({ queryKey: ['workflow-stats', null] });
    expect(await screen.findByText(/24-hour stats couldn.t load/)).toBeVisible();
    expect(screen.queryByRole('link', { name: /runs of .* in 24 hours/ })).toBeNull();
  });

  it('REQ-250: no workflows shows a named empty state', async () => {
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page([])),
        [`GET ${ALL_STATS}`]: () => json(200, stats([])),
      },
    });
    expect(await screen.findByRole('region', { name: 'No workflows yet' })).toBeVisible();
  });

  it('REQ-366: no workflows teaches what one is, links the API reference to create one and the demo docs', async () => {
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page([])),
        [`GET ${ALL_STATS}`]: () => json(200, stats([])),
      },
    });
    const empty = await screen.findByRole('region', { name: 'No workflows yet' });
    expect(empty).toHaveTextContent(
      'A set of steps that run in order each time something starts it.',
    );
    expect(within(empty).getAllByRole('link')).toHaveLength(2);
    expect(within(empty).getByRole('link', { name: 'Open the API reference' })).toHaveAttribute(
      'href',
      '/docs',
    );
    const learn = within(empty).getByRole('link', { name: /See the demo workflows/ });
    expect(learn).toHaveAccessibleName(/opens in a new tab/);
    expect(learn).toHaveAttribute('target', '_blank');
    expect(learn).toHaveAttribute('rel', 'noreferrer');
    expect(learn.getAttribute('href')).toMatch(/README\.md#demo-workflows$/);
    expect(await axeViolations(empty)).toEqual([]);
  });

  it('REQ-250: the v2 list has no axe violations', async () => {
    renderSignedIn({
      hash: '#/workflows',
      routes: {
        [`GET ${LIST}`]: () => json(200, page(seedIds)),
        [`GET ${ALL_STATS}`]: () => json(200, stats([statsRow(WF)])),
      },
    });
    await screen.findByRole('link', { name: `10 runs of ${WF} in 24 hours` });
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-250: a token tab keeps v1 calls on the list and the detail', async () => {
    const list = renderConsole({
      hash: '#/workflows',
      routes: {
        'GET /workflows': () =>
          json(
            200,
            SEEDS.map((s) => summaryFor(s.id)),
          ),
      },
    });
    await screen.findByRole('table');
    expect(paths(list.calls)).toEqual(['GET /workflows']);
    list.unmount();
    const detail = renderConsole({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    await screen.findByRole('heading', { level: 2, name: 'Nodes' });
    expect(screen.queryByRole('heading', { name: 'Versions' })).toBeNull();
    expect(paths(detail.calls)).toEqual([`GET /workflows/${WF}`]);
  });
});

/** A history of two versions, the second serving, and an optional changed draft. */
function history(draftChanged: boolean, over: Partial<VersionList> = {}): VersionList {
  return {
    workflow_id: WF,
    published_version: 2,
    draft_changed: draftChanged,
    versions: [
      { version: 2, created_at: '2026-11-30T10:00:00.000Z', serving: true, git: null },
      { version: 1, created_at: '2026-11-29T10:00:00.000Z', serving: false, git: null },
    ],
    next_before: null,
    ...over,
  };
}

const diff = (from: number | 'draft', to: number | 'draft'): WorkflowDiff => ({
  workflow_id: WF,
  from,
  to,
  changes: [
    {
      path: ['nodes', 'finance_gate', 'params', 'message'],
      kind: 'changed',
      before: 'Old message',
      after: '<b>New</b> message',
    },
    { path: ['limits', 'timeout_seconds'], kind: 'added', after: 120 },
  ],
});

function detailRoutes(opts: {
  draftChanged: boolean;
  versions?: () => VersionList;
  extra?: Record<string, Responder>;
}): Record<string, Responder> {
  return {
    [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
    [`GET ${ONE_STATS}`]: () => json(200, stats([statsRow(WF)])),
    [`GET ${VERSIONS}`]: () => json(200, opts.versions?.() ?? history(opts.draftChanged)),
    [`GET /workflows/${WF}/diff?from=2&to=draft`]: () => json(200, diff(2, 'draft')),
    [`GET /workflows/${WF}/diff?from=1&to=2`]: () => json(200, diff(1, 2)),
    [`GET /audit-events?targetType=workflow&targetId=${WF}`]: () =>
      json(200, { events: [], next_cursor: null }),
    ...opts.extra,
  };
}

describe('v2 workflow detail (signed in)', () => {
  it('REQ-250: shows the last 24 hours, the versions with the serving one, and the v1 facts', async () => {
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: detailRoutes({ draftChanged: false }) });
    const day = await screen.findByRole('region', { name: 'Last 24 hours' });
    await within(day).findByRole('link', { name: '10 runs in 24 hours' });
    expect(within(day).getByRole('link', { name: '2 failed runs in 24 hours' })).toHaveAttribute(
      'href',
      `#/runs?workflowId=${WF}&range=24h&status=failed`,
    );
    expect(day).toHaveTextContent('77.8%');
    expect(day).toHaveTextContent('1.5 s / 4.2 s');

    const versions = await screen.findByRole('table', { name: /Published versions/ });
    const rows = within(versions).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Serving now'),
      expect.stringContaining('Roll back to version 1'),
    ]);
    expect(screen.queryByRole('button', { name: 'Publish draft' })).toBeNull();
    // The v1 detail is still there.
    expect(screen.getByRole('heading', { level: 2, name: 'Nodes' })).toBeVisible();
  });

  it('REQ-250: with no draft, the diff compares the newest version with the one before, as escaped text', async () => {
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: detailRoutes({ draftChanged: false }) });
    const changes = await screen.findByRole('list', { name: 'Changes' });
    expect(screen.getByText('2 changes from version 1 to version 2.')).toBeVisible();
    const items = within(changes).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('nodes › finance_gate › params › message');
    expect(items[0]).toHaveTextContent('"<b>New</b> message"');
    expect(changes.querySelector('b')).toBeNull();
    expect(items[1]).toHaveTextContent('added');
    expect(items[1]).not.toHaveTextContent('−');
  });

  it('REQ-250: a changed draft offers Publish and the diff opens on serving to draft; the pickers change it', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        extra: {
          [`GET /workflows/${WF}/diff?from=1&to=draft`]: () =>
            json(200, { ...diff(1, 'draft'), changes: [] }),
        },
      }),
    });
    expect(
      await screen.findByText('The draft differs from version 2, which serves.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Publish draft' })).toBeEnabled();
    expect(await screen.findByText('2 changes from version 2 to draft.')).toBeVisible();
    await user.selectOptions(screen.getByRole('combobox', { name: 'From' }), 'Version 1');
    expect(await screen.findByText('No changes from version 1 to draft.')).toBeVisible();
    expect(paths(calls)).toContain(`GET /workflows/${WF}/diff?from=1&to=draft`);
  });

  it('REQ-250: Publish asks first, sends POST publish on confirm, announces it and reads the history again', async () => {
    const user = userEvent.setup();
    let published = false;
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        versions: () =>
          published
            ? history(false, {
                published_version: 3,
                versions: [
                  { version: 3, created_at: '2026-12-01T12:00:00.000Z', serving: true, git: null },
                  ...history(false).versions.map((v) => ({ ...v, serving: false })),
                ],
              })
            : history(true),
        extra: {
          [`POST /workflows/${WF}/publish`]: () => {
            published = true;
            return json(200, workflowFor(WF));
          },
          [`GET /workflows/${WF}/diff?from=2&to=3`]: () => json(200, diff(2, 3)),
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Publish draft' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Publish the draft of .*\?/);
    expect(dialog).toHaveTextContent('Runs already started keep the version they started on.');
    expect(await axeViolations(dialog)).toEqual([]);
    expect(paths(calls)).not.toContain(`POST /workflows/${WF}/publish`);
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    expect(
      await screen.findByText('Published. The draft is now the serving version.'),
    ).toBeVisible();
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Versions' })).toHaveFocus();
    });
    await screen.findByRole('cell', { name: '3' });
    expect(screen.queryByRole('button', { name: 'Publish draft' })).toBeNull();
    // The draft left the pickers, so the diff falls back to the previous version to the newest.
    expect(await screen.findByText('2 changes from version 2 to version 3.')).toBeVisible();
    expect(
      within(screen.getByRole('combobox', { name: 'To' })).queryByRole('option', { name: 'Draft' }),
    ).toBeNull();
    expect(paths(calls).filter((p) => p === `GET ${VERSIONS}`)).toHaveLength(2);
  });

  it('REQ-250: Cancel sends nothing and returns focus; a rollback with a draft warns it is replaced', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({ draftChanged: true }),
    });
    const button = await screen.findByRole('button', { name: 'Roll back to version 1' });
    await user.click(button);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('The unpublished draft is replaced');
    expect(within(dialog).getByRole('button', { name: 'Roll back to version 1' })).toHaveClass(
      'bg-danger-solid',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(button).toHaveFocus();
    expect(paths(calls).some((p) => p.startsWith('POST'))).toBe(false);
  });

  it('REQ-250: a confirmed rollback sends POST rollback and announces the version that serves', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: false,
        extra: {
          [`POST /workflows/${WF}/versions/1/rollback`]: () => json(200, workflowFor(WF)),
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Roll back to version 1' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).not.toHaveTextContent('draft is replaced');
    await user.click(within(dialog).getByRole('button', { name: 'Roll back to version 1' }));
    expect(
      await screen.findByText('Rolled back. Version 1 is published again and now serves.'),
    ).toBeVisible();
    expect(paths(calls)).toContain(`POST /workflows/${WF}/versions/1/rollback`);
  });

  it('REQ-250: a refused publish shows the api error and keeps the draft offered', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        extra: {
          [`POST /workflows/${WF}/publish`]: () =>
            apiError(403, 'forbidden', 'your role cannot publish'),
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Publish draft' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }),
    );
    expect(await screen.findByText(/your role cannot publish/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Publish draft' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Publish draft' })).toHaveFocus();
  });

  it('REQ-250: Load more versions reads the page before next_before, and shows its error', async () => {
    const user = userEvent.setup();
    let failOlder = true;
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: false,
        versions: () =>
          history(false, {
            published_version: 3,
            versions: [
              { version: 3, created_at: '2026-11-30T12:00:00.000Z', serving: true, git: null },
            ],
            next_before: 3,
          }),
        extra: {
          [`GET ${VERSIONS}?before=3`]: () =>
            failOlder
              ? apiError(500, 'internal_error', 'older broke')
              : json(200, history(false, { published_version: 3, next_before: null })),
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Load more versions' }));
    expect(await screen.findByText(/older broke/)).toBeVisible();
    // Only Load more failed: the history and its actions stay usable.
    expect(screen.getByRole('button', { name: 'Load more versions' })).toBeEnabled();
    failOlder = false;
    await user.click(screen.getByRole('button', { name: 'Load more versions' }));
    expect(await screen.findByRole('button', { name: 'Roll back to version 1' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Load more versions' })).toBeNull();
  });

  it('REQ-250: when the history fails to read again after a publish, it says so and holds rollback back', async () => {
    const user = userEvent.setup();
    let published = false;
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        extra: {
          [`GET ${VERSIONS}`]: () =>
            published ? apiError(403, 'forbidden', 'history down') : json(200, history(true)),
          [`POST /workflows/${WF}/publish`]: () => {
            published = true;
            return json(200, workflowFor(WF));
          },
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Publish draft' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }),
    );
    expect(await screen.findByText(/history down/)).toBeVisible();
    // The reply settled the draft, so it isn't offered again on a history that may be stale.
    expect(screen.queryByRole('button', { name: 'Publish draft' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Roll back to version 1' })).toBeDisabled();
  });

  it('REQ-250: the signed-in detail has no axe violations', async () => {
    renderSignedIn({ hash: `#/workflows/${WF}`, routes: detailRoutes({ draftChanged: true }) });
    await screen.findByText('2 changes from version 2 to draft.');
    await screen.findByRole('link', { name: '10 runs in 24 hours' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});

describe('undo after a version change (signed in)', () => {
  const toasts = () => within(screen.getByRole('region', { name: 'Notifications' }));
  const name = workflowFor(WF).name;
  const publish = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
    await user.click(await screen.findByRole('button', { name: 'Publish draft' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Publish' }),
    );
  };

  it('REQ-362: a publish offers Roll back to the version that served before, which runs at once', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        extra: {
          [`POST /workflows/${WF}/publish`]: () => json(200, workflowFor(WF)),
          [`POST /workflows/${WF}/versions/2/rollback`]: () => json(200, workflowFor(WF)),
        },
      }),
    });
    await publish(user);
    expect(await toasts().findByText(`Published ${name}`)).toBeVisible();
    expect(toasts().getByText('Version 2 served before.')).toBeVisible();
    await user.click(toasts().getByRole('button', { name: 'Roll back' }));
    // No second confirm: the toast is the way back, and it says how it went.
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await toasts().findByText(`Version 2 of ${name} serves again.`)).toBeVisible();
    expect(paths(calls).filter((p) => p.startsWith('POST'))).toEqual([
      `POST /workflows/${WF}/publish`,
      `POST /workflows/${WF}/versions/2/rollback`,
    ]);
    // Taking it back offers nothing further, so two toasts can't bounce between versions.
    await waitFor(() => {
      expect(toasts().queryAllByRole('button', { name: /Roll back|Undo/ })).toEqual([]);
    });
  });

  it('REQ-362: a rollback offers Undo back to the version that served before', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: false,
        extra: {
          [`POST /workflows/${WF}/versions/1/rollback`]: () => json(200, workflowFor(WF)),
          [`POST /workflows/${WF}/versions/2/rollback`]: () => json(200, workflowFor(WF)),
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Roll back to version 1' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Roll back to version 1',
      }),
    );
    await toasts().findByText(`${name} rolled back to version 1`);
    await user.click(toasts().getByRole('button', { name: 'Undo' }));
    expect(await toasts().findByText(`Version 2 of ${name} serves again.`)).toBeVisible();
    expect(paths(calls).filter((p) => p.startsWith('POST'))).toEqual([
      `POST /workflows/${WF}/versions/1/rollback`,
      `POST /workflows/${WF}/versions/2/rollback`,
    ]);
  });

  it('REQ-362: a first publish has nothing to go back to and offers no toast', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        versions: () => history(true, { published_version: null, versions: [] }),
        extra: { [`POST /workflows/${WF}/publish`]: () => json(200, workflowFor(WF)) },
      }),
    });
    await publish(user);
    expect(
      await screen.findByText('Published. The draft is now the serving version.'),
    ).toBeVisible();
    expect(toasts().queryAllByRole('button')).toEqual([]);
  });

  it('REQ-362: an Undo pressed after leaving the page still runs and its failure shows as an error toast', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        extra: {
          [`POST /workflows/${WF}/publish`]: () => json(200, workflowFor(WF)),
          [`POST /workflows/${WF}/versions/2/rollback`]: () =>
            apiError(403, 'forbidden', 'your role cannot roll back'),
          'GET /workflows': () => json(200, []),
        },
      }),
    });
    await publish(user);
    await toasts().findByText(`Published ${name}`);
    window.location.hash = '#/workflows';
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Versions' })).toBeNull();
    });
    await user.click(toasts().getByRole('button', { name: 'Roll back' }));
    const error = await toasts().findByText(`Couldn’t undo: Published ${name}`);
    expect(error.closest('[role="alert"], [data-type="error"]')).not.toBeNull();
    expect(toasts().getByText('your role cannot roll back')).toBeVisible();
    expect(paths(calls)).toContain(`POST /workflows/${WF}/versions/2/rollback`);
  });

  it('REQ-362: a newer change withdraws the older toast, so it can’t restore a stale version', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: false,
        extra: {
          [`POST /workflows/${WF}/versions/1/rollback`]: () => json(200, workflowFor(WF)),
        },
      }),
    });
    const rollback = async (): Promise<void> => {
      await user.click(await screen.findByRole('button', { name: 'Roll back to version 1' }));
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', {
          name: 'Roll back to version 1',
        }),
      );
      await toasts().findByText(`${name} rolled back to version 1`);
    };
    await rollback();
    await rollback();
    await waitFor(() => {
      expect(toasts().getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
    });
  });

  it('REQ-362: the older offer is withdrawn even after the page was left and opened again', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: detailRoutes({
        draftChanged: true,
        extra: {
          [`POST /workflows/${WF}/publish`]: () => json(200, workflowFor(WF)),
          [`POST /workflows/${WF}/versions/1/rollback`]: () => json(200, workflowFor(WF)),
          'GET /workflows': () => json(200, []),
        },
      }),
    });
    await publish(user);
    await toasts().findByRole('button', { name: 'Roll back' });
    window.location.hash = '#/workflows';
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Versions' })).toBeNull();
    });
    window.location.hash = `#/workflows/${WF}`;
    await user.click(await screen.findByRole('button', { name: 'Roll back to version 1' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Roll back to version 1',
      }),
    );
    await toasts().findByText(`${name} rolled back to version 1`);
    await waitFor(() => {
      expect(toasts().queryAllByRole('button', { name: 'Roll back' })).toEqual([]);
    });
    expect(toasts().getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
  });
});
