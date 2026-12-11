// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs, OrgAuditEvent, OrgAuditEventList } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { multiTenant } from '../support/operator.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const ws = (id: string, slug: string, name: string, archived: boolean) => ({
  id,
  slug,
  name,
  role: 'owner' as const,
  archived,
});

const MY_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_1',
      slug: 'acme',
      name: 'Acme',
      role: 'owner',
      personal: false,
      workspaces: [
        ws('ws_1', 'prod', 'Production', false),
        ws('ws_2', 'stg', 'Staging', false),
        ws('ws_3', 'old', 'Old', true),
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};

const event = (over: Partial<OrgAuditEvent>): OrgAuditEvent => ({
  id: '1',
  workspace_id: 'ws_1',
  occurred_at: '2026-12-10T10:00:00.000000Z',
  actor_type: 'user',
  actor_id: 'usr_1',
  channel: 'console',
  area: 'workflows',
  action: 'published',
  target_type: 'workflow',
  target_id: 'wf_expense',
  outcome: 'success',
  summary: {},
  request_id: 'req_1',
  trace_id: null,
  sealed: true,
  ...over,
});
const newer = event({ id: '12', workspace_id: 'ws_2', action: 'archived' });
const older = event({ id: '11', workspace_id: 'ws_unknown', action: 'read', outcome: 'denied' });
const list = (events: OrgAuditEvent[], next: string | null = null): OrgAuditEventList => ({
  events,
  next_cursor: next,
});

function open(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/settings/admin/org-audit',
    routes: {
      'GET /ops/flags': multiTenant,
      'GET /me/orgs': () => json(200, MY_ORGS),
      ...routes,
    },
  });
}

const orgCalls = (calls: { path: string }[]) =>
  calls.map((c) => c.path).filter((p) => p.startsWith('/org/audit-events'));

// The select renders before GET /me/orgs answers, so wait for the org's workspaces to be offered.
async function workspaceSelect(): Promise<HTMLElement> {
  const select = await screen.findByRole('combobox', { name: 'Workspace' });
  await within(select).findByRole('option', { name: 'Staging' });
  return select;
}

describe('org audit page (REQ-735)', () => {
  it('REQ-735: lists events newest first with the workspace name, falling back to the id', async () => {
    const view = open({ 'GET /org/audit-events': () => json(200, list([newer, older])) });
    await pageHeading('Org audit');
    await workspaceSelect();
    const table = await screen.findByRole('table', { name: 'Org audit events, newest first' });
    const [head, first, second] = within(table).getAllByRole('row');
    expect(head).toHaveTextContent('Workspace');
    expect(first).toHaveTextContent('Staging');
    expect(first).toHaveTextContent('workflows archived');
    expect(second).toHaveTextContent('ws_unknown');
    expect(orgCalls(view.calls)).toEqual(['/org/audit-events']);
    const nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    expect(nav.getByRole('link', { name: 'Org audit' })).toHaveAttribute('aria-current', 'page');
  });

  it('REQ-735: the workspace filter sends workspaceId and offers only active workspaces', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /org/audit-events': () => json(200, list([newer, older])),
      'GET /org/audit-events?workspaceId=ws_2': () => json(200, list([newer])),
    });
    const select = await workspaceSelect();
    expect(within(select).queryByRole('option', { name: 'Old' })).not.toBeInTheDocument();
    await user.selectOptions(select, 'ws_2');
    await waitFor(() => {
      expect(orgCalls(view.calls)).toContain('/org/audit-events?workspaceId=ws_2');
    });
    await waitFor(() => {
      expect(screen.queryByText('ws_unknown')).not.toBeInTheDocument();
    });
  });

  it('REQ-735: the other filters are sent as on the workspace audit page', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /org/audit-events': () => json(200, list([newer])),
      'GET /org/audit-events?outcome=denied': () => json(200, list([older])),
      'GET /org/audit-events?outcome=denied&targetId=wf_x': () => json(200, list([older])),
    });
    const filters = await screen.findByRole('complementary', { name: 'Filters' });
    await user.click(within(filters).getByRole('radio', { name: 'denied' }));
    await waitFor(() => {
      expect(orgCalls(view.calls)).toContain('/org/audit-events?outcome=denied');
    });
    await user.type(screen.getByLabelText('Target id'), 'wf_x');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => {
      expect(orgCalls(view.calls)).toContain('/org/audit-events?outcome=denied&targetId=wf_x');
    });
  });

  it('REQ-735: Load more sends the cursor', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /org/audit-events': () => json(200, list([newer], 'cur_2')),
      'GET /org/audit-events?cursor=cur_2': () => json(200, list([older])),
    });
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('ws_unknown')).toBeInTheDocument();
    expect(orgCalls(view.calls)).toContain('/org/audit-events?cursor=cur_2');
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('REQ-735: export links carry the filters and the format', async () => {
    const user = userEvent.setup();
    open({
      'GET /org/audit-events': () => json(200, list([newer])),
      'GET /org/audit-events?workspaceId=ws_2': () => json(200, list([newer])),
      'GET /org/audit-events?outcome=denied&workspaceId=ws_2': () => json(200, list([older])),
      'GET /org/audit-events?outcome=denied&targetId=wf_x&workspaceId=ws_2': () =>
        json(200, list([older])),
    });
    await user.selectOptions(await workspaceSelect(), 'ws_2');
    const filters = screen.getByRole('complementary', { name: 'Filters' });
    await user.click(within(filters).getByRole('radio', { name: 'denied' }));
    await user.type(screen.getByLabelText('Target id'), 'wf_x');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    const params = 'outcome=denied&targetId=wf_x&workspaceId=ws_2';
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute(
        'href',
        `/org/audit-events/export?${params}&format=csv`,
      );
    });
    expect(screen.getByRole('link', { name: 'Export JSONL' })).toHaveAttribute(
      'href',
      `/org/audit-events/export?${params}&format=jsonl`,
    );
  });

  it('REQ-735: a refusal on a filtered view keeps the filters so they can be cleared', async () => {
    const user = userEvent.setup();
    open({
      'GET /org/audit-events': () => json(200, list([newer])),
      'GET /org/audit-events?workspaceId=ws_2': () =>
        apiError(403, 'forbidden', 'Owner or admin required'),
    });
    await user.selectOptions(await workspaceSelect(), 'ws_2');
    expect(
      await screen.findByText('Only org owners and admins can see the org audit.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Workspace' })).toHaveValue('');
    expect(
      screen.queryByText('Only org owners and admins can see the org audit.'),
    ).not.toBeInTheDocument();
  });

  it('REQ-735: a 403 says only org owners and admins can see the org audit', async () => {
    open({ 'GET /org/audit-events': () => apiError(403, 'forbidden', 'Owner or admin required') });
    expect(
      await screen.findByText('Only org owners and admins can see the org audit.'),
    ).toBeInTheDocument();
  });

  it('REQ-735: a 404 says the org audit is not available on this install', async () => {
    open({ 'GET /org/audit-events': () => apiError(404, 'not_found', 'Not found') });
    expect(
      await screen.findByText("The org audit isn't available on this install."),
    ).toBeInTheDocument();
  });

  it('REQ-735: an empty list says no org events match', async () => {
    open({ 'GET /org/audit-events': () => json(200, list([])) });
    expect(await screen.findByText('No org events match these filters')).toBeInTheDocument();
  });

  it('REQ-735: a single-mode install has no Org audit link and asks nothing', async () => {
    const view = renderSignedIn({ hash: '#/settings/admin/org-audit' });
    await pageHeading('Org audit');
    expect(
      await screen.findByText("The org audit isn't available on this install."),
    ).toBeInTheDocument();
    expect(orgCalls(view.calls)).toEqual([]);
    expect(
      within(screen.getByRole('navigation', { name: 'Admin' })).queryByRole('link', {
        name: 'Org audit',
      }),
    ).not.toBeInTheDocument();
  });

  it('REQ-735: axe has no violations', async () => {
    open({ 'GET /org/audit-events': () => json(200, list([newer, older], 'cur_2')) });
    await screen.findByRole('table', { name: 'Org audit events, newest first' });
    expect(await axeViolations(document.body)).toEqual([]);
  });
});
