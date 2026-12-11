// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AuditEvent, AuditEventList, AuditVerifyResult } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const event = (over: Partial<AuditEvent>): AuditEvent => ({
  id: '1',
  occurred_at: '2026-11-30T10:00:00.000000Z',
  actor_type: 'user',
  actor_id: 'usr_1',
  channel: 'console',
  area: 'workflows',
  action: 'published',
  target_type: 'workflow',
  target_id: 'wf_expense_approval',
  outcome: 'success',
  summary: {},
  request_id: 'req_1',
  trace_id: null,
  sealed: true,
  ...over,
});

const published = event({
  id: '12',
  summary: { before: { status: 'draft', version: 2 }, after: { status: 'published', version: 2 } },
});
const denied = event({
  id: '11',
  area: 'secrets',
  action: 'read',
  actor_type: 'api_key',
  actor_id: 'key_9',
  channel: 'api',
  target_type: 'secret',
  target_id: 'SMTP_PASSWORD',
  outcome: 'denied',
  summary: { reason: 'scope' },
});

const list = (events: AuditEvent[], next: string | null = null): AuditEventList => ({
  events,
  next_cursor: next,
});
const verified: AuditVerifyResult = {
  status: 'verified',
  from: null,
  to: null,
  events_checked: 12,
  events_unsealed: 1,
  seals_checked: 3,
  seals_retired: 0,
  first_seq: 1,
  last_seq: 3,
  broken: null,
};

const WEEK_AGO = encodeURIComponent(new Date(NOW.getTime() - 7 * 86_400_000).toISOString());
const DAY_AGO = encodeURIComponent(new Date(NOW.getTime() - 86_400_000).toISOString());
const filters = () => screen.getByRole('complementary', { name: 'Filters' });
const paths = (calls: { path: string }[]) => calls.map((c) => c.path);
const auditCalls = (calls: { path: string }[]) =>
  paths(calls).filter((p) => p.startsWith('/audit-events'));

describe('audit log', () => {
  it('REQ-257: a token tab keeps v1’s nav and the page asks for a session, calling nothing', async () => {
    const { calls } = renderConsole({ hash: '#/settings/audit' });
    expect(
      await screen.findByText(
        "The audit log needs a signed-in session. A token tab can't open it.",
      ),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).queryByRole('link', {
        name: 'Audit log',
      }),
    ).not.toBeInTheDocument();
    expect(auditCalls(calls)).toEqual([]);
  });

  it('REQ-257: a signed-in session gets the table, the chain badge and the nav link', async () => {
    const { calls } = renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published, denied])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    const table = await screen.findByRole('table', { name: 'Audit events, newest first' });
    const [, first, second] = within(table).getAllByRole('row');
    // A narrow slot scrolls the table in its own region instead of squeezing columns (REQ-256).
    const region = screen.getByRole('region', { name: 'Audit events, newest first' });
    expect(region).toContainElement(table);
    expect(region).toHaveAttribute('tabindex', '0');
    expect(table).toHaveClass('md:min-w-[48rem]');
    expect(first).toHaveTextContent('user usr_1');
    expect(first).toHaveTextContent('workflows published');
    expect(
      within(first ?? document.body).getByRole('link', { name: 'wf_expense_approval' }),
    ).toHaveAttribute('href', '#/workflows/wf_expense_approval');
    expect(second).toHaveTextContent('api_key key_9');
    expect(second).toHaveTextContent('denied');
    expect(
      await screen.findByText('Chain verified: 12 events checked, 1 not sealed yet.'),
    ).toBeInTheDocument();
    const link = within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
      name: 'Audit log',
    });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(document.title).toBe('Audit log · Relay');
    expect(auditCalls(calls)).toEqual(['/audit-events', '/audit-events/verify']);
  });

  it('REQ-257: the events sit in a panel and the exports in the page head', async () => {
    renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published, denied])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    const table = await screen.findByRole('table', { name: 'Audit events, newest first' });
    const panel = table.closest<HTMLElement>('[data-panel]');
    expect(panel).toHaveAccessibleName('Events');
    expect(
      within(panel ?? document.createElement('div')).getByText('2 loaded'),
    ).toBeInTheDocument();
    const head = screen
      .getByRole('heading', { level: 1, name: 'Audit log' })
      .closest<HTMLElement>('[data-page-header]');
    expect(
      within(head ?? document.createElement('div')).getByRole('link', { name: 'Export CSV' }),
    ).toBeInTheDocument();
  });

  it('REQ-257: facets, range and target search go into the URL, the list, the check and the export', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published, denied])),
        'GET /audit-events?outcome=denied': () => json(200, list([denied])),
        [`GET /audit-events?from=${WEEK_AGO}&outcome=denied`]: () => json(200, list([denied])),
        [`GET /audit-events?from=${WEEK_AGO}&outcome=denied&targetId=SMTP_PASSWORD`]: () =>
          json(200, list([denied])),
        'GET /audit-events/verify': () => json(200, verified),
        [`GET /audit-events/verify?from=${WEEK_AGO}`]: () => json(200, verified),
      },
    });
    await screen.findByRole('table');
    await user.click(within(filters()).getByRole('radio', { name: 'denied' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/audit?outcome=denied');
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Time' }), '7d');
    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/audit?outcome=denied&range=7d');
    });
    await user.type(screen.getByRole('textbox', { name: 'Target id' }), 'SMTP_PASSWORD{Enter}');
    await waitFor(() => {
      expect(window.location.hash).toBe(
        '#/settings/audit?outcome=denied&range=7d&target=SMTP_PASSWORD',
      );
    });
    expect(paths(calls)).toContain(
      `/audit-events?from=${WEEK_AGO}&outcome=denied&targetId=SMTP_PASSWORD`,
    );
    expect(paths(calls)).toContain(`/audit-events/verify?from=${WEEK_AGO}`);
    expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute(
      'href',
      `/audit-events/export?from=${WEEK_AGO}&outcome=denied&targetId=SMTP_PASSWORD&format=csv`,
    );
    expect(screen.getByRole('link', { name: 'Export JSONL' })).toHaveAttribute(
      'href',
      `/audit-events/export?from=${WEEK_AGO}&outcome=denied&targetId=SMTP_PASSWORD&format=jsonl`,
    );
  });

  it('REQ-257: a row opens the side panel with the before and after diff, without refetching', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/settings/audit?area=workflows',
      routes: {
        'GET /audit-events?area=workflows': () => json(200, list([published])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    await screen.findByRole('table', { name: 'Audit events, newest first' });
    const before = auditCalls(calls).length;
    await user.click(screen.getByRole('link', { name: /^Event 12,/ }));
    const panel = await screen.findByRole('complementary', { name: 'Event 12' });
    expect(window.location.hash).toBe('#/settings/audit?area=workflows&event=12');
    const diff = within(panel).getByRole('table', { name: 'Before and after' });
    const status = within(diff).getByRole('rowheader', { name: /^status ?\(changed\)$/ });
    expect(status.closest('tr')).toHaveTextContent('"draft""published"');
    expect(within(diff).getByRole('rowheader', { name: 'version' })).toBeInTheDocument();
    expect(
      within(panel).getByRole('link', { name: 'Open workflow wf_expense_approval' }),
    ).toHaveAttribute('href', '#/workflows/wf_expense_approval');
    expect(auditCalls(calls)).toHaveLength(before);
    expect(within(panel).getByRole('heading', { name: 'Event 12' })).toHaveFocus();
    await user.click(within(panel).getByRole('link', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('complementary', { name: 'Event 12' })).not.toBeInTheDocument();
    });
    expect(window.location.hash).toBe('#/settings/audit?area=workflows');
    expect(screen.getByRole('link', { name: /^Event 12,/ })).toHaveFocus();
  });

  it('REQ-257: other summary details show as text, and an event with no diff says so', async () => {
    renderSignedIn({
      hash: '#/settings/audit?event=11',
      routes: {
        'GET /audit-events': () => json(200, list([published, denied])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    const panel = await screen.findByRole('complementary', { name: 'Event 11' });
    expect(within(panel).getByText('This event records no before and after.')).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: 'Other details' })).toHaveTextContent(
      '"reason": "scope"',
    );
    expect(within(panel).getByText('secret SMTP_PASSWORD')).toBeInTheDocument();
  });

  it('REQ-257: a broken chain names its seal and reason; a range too large says to narrow it', async () => {
    renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published])),
        'GET /audit-events/verify': () =>
          json(200, {
            ...verified,
            status: 'broken',
            broken: { seq: 4, reason: 'hash_mismatch' },
          }),
      },
    });
    expect(await screen.findByText('Chain broken at seal 4: hash_mismatch.')).toBeInTheDocument();
  });

  it('REQ-257: a chain too long to check asks for a shorter range', async () => {
    renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published])),
        'GET /audit-events/verify': () =>
          apiError(422, 'range_too_large', 'More than 100000 events in this range.'),
      },
    });
    expect(
      await screen.findByText('Chain not checked: too many events. Pick a shorter time range.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-257: load more follows next_cursor with the same filters', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/settings/audit?outcome=success',
      routes: {
        'GET /audit-events?outcome=success': () => json(200, list([published], 'c1')),
        'GET /audit-events?outcome=success&cursor=c1': () =>
          json(200, list([event({ id: '3', action: 'created' })])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('link', { name: /^Event 3,/ })).toBeInTheDocument();
    expect(paths(calls)).toContain('/audit-events?outcome=success&cursor=c1');
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('REQ-257: nothing matching shows a named empty state, and Clear filters drops every filter', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/settings/audit?area=secrets&channel=cli&actor=api_key&range=24h&target=x',
      routes: {
        'GET /audit-events': () => json(200, list([published])),
        [`GET /audit-events?from=${DAY_AGO}&area=secrets&channel=cli&actorType=api_key&targetId=x`]:
          () => json(200, list([])),
        'GET /audit-events/verify': () => json(200, verified),
        [`GET /audit-events/verify?from=${DAY_AGO}`]: () => json(200, verified),
      },
    });
    expect(await screen.findByRole('region', { name: 'No matching events' })).toBeInTheDocument();
    expect(within(filters()).getByRole('radio', { name: 'secrets' })).toBeChecked();
    expect(within(filters()).getByRole('radio', { name: 'cli' })).toBeChecked();
    expect(within(filters()).getByRole('radio', { name: 'api_key' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/audit');
    });
    expect(await screen.findByRole('link', { name: /^Event 12,/ })).toBeInTheDocument();
    expect(
      screen.getByText('Without a time range, an export of more than 50,000 events is refused.'),
    ).toBeInTheDocument();
  });

  it('REQ-257: an area picked in the facets goes in the URL and the list call', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published])),
        'GET /audit-events?area=secrets': () => json(200, list([])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    await screen.findByRole('table');
    await user.click(within(filters()).getByRole('radio', { name: 'secrets' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/audit?area=secrets');
    });
    await screen.findByRole('region', { name: 'No matching events' });
    expect(paths(calls)).toContain('/audit-events?area=secrets');
  });

  it('REQ-257: without audit:read the page says so, with no table, export or alert', async () => {
    renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => apiError(403, 'forbidden', 'Missing scope audit:read.'),
        'GET /audit-events/verify': () => apiError(403, 'forbidden', 'Missing scope audit:read.'),
      },
    });
    expect(
      await screen.findByText('Only admins and owners can read the audit log.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Export CSV' })).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('REQ-257: a failed load more keeps the loaded rows and shows the error', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/settings/audit',
      routes: {
        'GET /audit-events': () => json(200, list([published], 'c1')),
        'GET /audit-events?cursor=c1': () => apiError(500, 'internal_error', 'Something broke.'),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Event 12,/ })).toBeInTheDocument();
  });

  it('REQ-257: a link to an event past the first page reads on until it finds it', async () => {
    const { calls } = renderSignedIn({
      hash: '#/settings/audit?target=wf_expense_approval&event=3',
      routes: {
        'GET /audit-events?targetId=wf_expense_approval': () => json(200, list([published], 'c1')),
        'GET /audit-events?targetId=wf_expense_approval&cursor=c1': () =>
          json(200, list([event({ id: '3', action: 'created' })])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    expect(await screen.findByRole('complementary', { name: 'Event 3' })).toBeInTheDocument();
    expect(paths(calls)).toContain('/audit-events?targetId=wf_expense_approval&cursor=c1');
  });

  it('REQ-257: a workflow page shows its audit history for a session, and only a quiet line without the role', async () => {
    const wf = workflowFor('wf_expense_approval');
    const { calls } = renderSignedIn({
      hash: '#/workflows/wf_expense_approval',
      routes: {
        'GET /workflows/wf_expense_approval': () => json(200, wf),
        'GET /audit-events?targetType=workflow&targetId=wf_expense_approval': () =>
          json(200, list([published])),
      },
    });
    const history = await screen.findByRole('region', { name: 'Audit history' });
    expect(await within(history).findByRole('link', { name: /^Event 12,/ })).toHaveAttribute(
      'href',
      '#/settings/audit?target=wf_expense_approval&event=12',
    );
    expect(auditCalls(calls)).toEqual([
      '/audit-events?targetType=workflow&targetId=wf_expense_approval',
    ]);
  });

  it('REQ-257: without audit:read the history says so instead of an error', async () => {
    renderSignedIn({
      hash: '#/workflows/wf_expense_approval',
      routes: {
        'GET /workflows/wf_expense_approval': () => json(200, workflowFor('wf_expense_approval')),
        'GET /audit-events?targetType=workflow&targetId=wf_expense_approval': () =>
          apiError(403, 'forbidden', 'Missing scope audit:read.'),
        // The REQ-250 sections beside it, so only the history could raise an alert.
        'GET /runs?workflowId=wf_expense_approval&limit=6': () =>
          json(200, { runs: [], next_cursor: null }),
        'GET /stats/workflows?workflowId=wf_expense_approval': () =>
          json(200, { from: '2026-11-28T10:00:00Z', to: '2026-11-29T10:00:00Z', workflows: [] }),
        'GET /workflows/wf_expense_approval/versions': () =>
          json(200, {
            workflow_id: 'wf_expense_approval',
            published_version: 1,
            draft_changed: false,
            versions: [
              { version: 1, created_at: '2026-11-28T10:00:00.000Z', serving: true, git: null },
            ],
            next_before: null,
          }),
      },
    });
    expect(
      await screen.findByText('Only admins and owners can read the audit history.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-257: a token tab’s workflow page makes no audit call', async () => {
    const { calls } = renderConsole({
      hash: '#/workflows/wf_expense_approval',
      routes: {
        'GET /workflows/wf_expense_approval': () => json(200, workflowFor('wf_expense_approval')),
      },
    });
    await screen.findByRole('heading', { name: 'Nodes' });
    expect(screen.queryByRole('region', { name: 'Audit history' })).not.toBeInTheDocument();
    expect(auditCalls(calls)).toEqual([]);
  });

  it('REQ-257, REQ-256: the audit log with an open event has no axe violations', async () => {
    renderSignedIn({
      hash: '#/settings/audit?event=12',
      routes: {
        'GET /audit-events': () => json(200, list([published, denied])),
        'GET /audit-events/verify': () => json(200, verified),
      },
    });
    await screen.findByRole('complementary', { name: 'Event 12' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
