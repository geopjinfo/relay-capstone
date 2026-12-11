// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { focusManager } from '@tanstack/react-query';
import type {
  MyOrgs,
  OperatorActiveGrant,
  SupportGrantHistory,
  SupportRunDetail,
  SupportRunList,
  SupportWorkflowList,
} from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { ACME, BETA, multiTenant } from '../support/operator.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const UNTIL = '2026-12-12T10:00:00.000Z';
const WORKFLOWS: SupportWorkflowList = {
  expires_at: UNTIL,
  workflows: [
    {
      workspace_id: 'ws_1',
      id: 'wf_invoice',
      name: 'Invoice sync',
      status: 'published',
      published_version: 3,
      created_at: '2026-11-02T10:00:00.000Z',
      updated_at: '2026-12-01T10:00:00.000Z',
    },
  ],
};
const RUN = {
  workspace_id: 'ws_1',
  id: 'run_1',
  workflow_id: 'wf_invoice',
  workflow_name: 'Invoice sync',
  status: 'failed',
  trigger_type: 'webhook',
  error: { code: 'http_5xx', message: 'Upstream answered 502' },
  created_at: '2026-12-09T10:00:00.000Z',
  started_at: '2026-12-09T10:00:01.000Z',
  finished_at: '2026-12-09T10:00:05.000Z',
} as const satisfies SupportRunList['runs'][number];
const RUNS: SupportRunList = { expires_at: UNTIL, runs: [RUN] };
const DETAIL: SupportRunDetail = {
  expires_at: UNTIL,
  run: RUN,
  steps: [
    {
      step_seq: 1,
      node_id: 'fetch_invoice',
      node_type: 'http',
      status: 'failed',
      attempt: 2,
      error: { code: 'http_5xx', message: 'Upstream answered 502' },
      started_at: '2026-12-09T10:00:02.000Z',
      finished_at: '2026-12-09T10:00:05.000Z',
    },
  ],
};

const ORG = 'GET /operator/orgs/org_acme';
const SUPPORT = '/operator/orgs/org_acme/support/';
const GRANTS = `${SUPPORT}grants`;
const HISTORY = `GET ${GRANTS}`;

function open(routes: Record<string, Responder> = {}, hash = '#/operator/orgs/org_acme') {
  return renderSignedIn({
    hash,
    routes: {
      'GET /ops/flags': multiTenant,
      'GET /operator/orgs?limit=1': () => json(200, { orgs: [ACME], next_cursor: null }),
      [ORG]: () => json(200, ACME),
      [HISTORY]: () => json(200, { grants: [] } satisfies SupportGrantHistory),
      ...routes,
    },
  });
}

const withGrant: Record<string, Responder> = {
  [`GET ${SUPPORT}workflows`]: () => json(200, WORKFLOWS),
  [`GET ${SUPPORT}runs`]: () => json(200, RUNS),
  [`GET ${SUPPORT}workspaces/ws_1/runs/run_1`]: () => json(200, DETAIL),
};

const MY_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_ops',
      slug: 'ops',
      name: 'Ops',
      role: 'owner',
      personal: false,
      workspaces: [
        { id: 'ws_a', slug: 'a', name: 'Alpha', role: 'owner', archived: false },
        { id: 'ws_b', slug: 'b', name: 'Bravo', role: 'owner', archived: false },
      ],
    },
  ],
  last_used: { org_id: 'org_ops', workspace_id: 'ws_a' },
  can_create_org: true,
};

// The grant history sits under the same prefix but reads no tenant data, so it isn't one of these.
const isSupportRead = (c: Recorded): boolean =>
  c.path.startsWith(SUPPORT) && !c.path.startsWith(GRANTS);

const supportReads = (calls: Recorded[]): number => calls.filter(isSupportRead).length;

const sent = (calls: Recorded[], method: string, path: string): unknown =>
  JSON.parse(calls.findLast((c) => c.method === method && c.path === path)?.body ?? 'null');

const limitRow = (name: RegExp) =>
  within(
    within(screen.getByRole('region', { name: 'Limits by source' })).getByRole('row', { name }),
  );

describe('operator org detail (REQ-780)', () => {
  it('REQ-780: shows the usage, the limits from plan and override, and the state', async () => {
    open({ [ORG]: () => json(200, BETA) });
    await pageHeading('Beta');
    expect(screen.getByText('Operator · org_beta')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent(
      /Suspended since.*Card testing/,
    );
    const usage = within(screen.getByRole('region', { name: 'Usage this month' }));
    expect(usage.getByText('1,250')).toBeInTheDocument();
    expect(usage.getByText('$2.50')).toBeInTheDocument();
    const runs = limitRow(/^Runs a month/);
    expect(runs.getAllByRole('cell').map((c) => c.textContent)).toEqual(['1,000', '50', '1,000']);
    expect(limitRow(/^Members/).getAllByRole('cell')[1]).toHaveTextContent('—');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-780: frames the operator org detail as preview panels', async () => {
    open();
    await pageHeading('Acme');
    expect(screen.getByText('Operator · org_acme')).toBeInTheDocument();
    for (const name of [
      'Organization facts',
      'Usage this month',
      'Limits',
      'Active support grant',
      'Grant history',
      'Support access',
    ]) {
      expect(screen.getByRole('region', { name })).toHaveAttribute('data-panel', '');
    }
  });

  it('REQ-780: the override editor checks each value as the contract does before it sends', async () => {
    const user = userEvent.setup();
    const view = open({
      'PUT /operator/orgs/org_acme/limits': () =>
        json(200, { ...ACME, limits_override: { runs_per_month: 2000, members: null } }),
    });
    await pageHeading('Acme');
    await user.click(screen.getByRole('button', { name: 'Edit override' }));
    const form = within(screen.getByRole('form', { name: 'Limits override' }));
    await user.selectOptions(form.getByLabelText('Runs a month: source'), 'set');
    await user.type(form.getByLabelText('Runs a month: value'), '1.5');
    await user.selectOptions(form.getByLabelText('Run retention (days): source'), 'set');
    await user.type(form.getByLabelText('Run retention (days): value'), '0');
    await user.click(form.getByRole('button', { name: 'Save override' }));
    const runs = form.getByLabelText('Runs a month: value');
    expect(runs).toHaveAttribute('aria-invalid', 'true');
    expect(runs).toHaveFocus();
    expect(form.getByText('Enter a whole number from 0.')).toBeInTheDocument();
    expect(form.getByText('Enter a whole number from 1 to 3,650.')).toBeInTheDocument();
    expect(view.calls.some((c) => c.method === 'PUT')).toBe(false);

    await user.clear(runs);
    await user.type(runs, '2000');
    await user.selectOptions(form.getByLabelText('Run retention (days): source'), 'plan');
    await user.selectOptions(form.getByLabelText('Members: source'), 'none');
    await user.click(form.getByRole('button', { name: 'Save override' }));
    expect(await screen.findByText('Limits saved.')).toBeInTheDocument();
    expect(sent(view.calls, 'PUT', '/operator/orgs/org_acme/limits')).toEqual({
      limits: { runs_per_month: 2000, members: null },
    });
    expect(screen.queryByRole('form', { name: 'Limits override' })).toBeNull();
  });

  it('REQ-780: the editor starts from the override, and Clear override sends null', async () => {
    const user = userEvent.setup();
    const view = open({
      [ORG]: () => json(200, { ...BETA, id: 'org_acme' }),
      'PUT /operator/orgs/org_acme/limits': () => json(200, { ...BETA, limits_override: null }),
    });
    await pageHeading('Beta');
    await user.click(screen.getByRole('button', { name: 'Edit override' }));
    const form = within(screen.getByRole('form', { name: 'Limits override' }));
    expect(form.getByLabelText('Runs a month: source')).toHaveValue('set');
    expect(form.getByLabelText('Runs a month: value')).toHaveValue('50');
    await user.click(form.getByRole('button', { name: 'Clear override' }));
    expect(await screen.findByText('Override cleared.')).toBeInTheDocument();
    expect(sent(view.calls, 'PUT', '/operator/orgs/org_acme/limits')).toEqual({ limits: null });
  });

  it('REQ-780: an org with no plan has no override to edit', async () => {
    open({
      [ORG]: () =>
        json(200, { ...ACME, plan_key: null, plan_limits: null, effective_limits: null }),
    });
    await pageHeading('Acme');
    expect(screen.getByText(/has no plan yet/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit override' })).toBeNull();
  });

  it('REQ-780: an unknown org, or a non-operator, gets the same refusal', async () => {
    open({ [ORG]: () => apiError(404, 'not_found', 'Route not found') });
    expect(
      await screen.findByText('No such organization, or you aren’t a platform operator.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All organizations' })).toBeInTheDocument();
  });
});

describe('operator support reads (REQ-781)', () => {
  it('REQ-781: nothing is read under support access until the operator asks', async () => {
    const user = userEvent.setup();
    const view = open();
    await pageHeading('Acme');
    expect(screen.getByText(/recorded in the audit log of every workspace/)).toBeInTheDocument();
    expect(view.calls.some(isSupportRead)).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Read under support access' }));
    // No grant: the api's 404, said plainly.
    expect(await screen.findByRole('region', { name: 'No active support access' })).toBeVisible();
    expect(view.calls.filter(isSupportRead).map((c) => c.path)).toEqual([
      `${SUPPORT}workflows`,
      `${SUPPORT}runs`,
    ]);
  });

  it('REQ-781: with a grant, lists workflows and runs, and opens one run with its steps', async () => {
    const user = userEvent.setup();
    const view = open(withGrant);
    await pageHeading('Acme');
    await user.click(screen.getByRole('button', { name: 'Read under support access' }));
    const support = within(await screen.findByRole('region', { name: 'Support access' }));
    expect(await support.findByText(/Support access until/)).toBeInTheDocument();
    const workflows = within(support.getByRole('region', { name: 'Workflows' }));
    expect(workflows.getByRole('rowheader', { name: /Invoice sync/ })).toBeInTheDocument();
    const runs = within(support.getByRole('region', { name: 'Recent runs' }));
    expect(runs.getByText('Upstream answered 502')).toBeInTheDocument();
    expect(runs.getByText('webhook')).toBeInTheDocument();

    await user.click(runs.getByRole('link', { name: 'run_1' }));
    const steps = within(await screen.findByRole('region', { name: 'Run steps' }));
    expect(steps.getByRole('rowheader', { name: 'fetch_invoice' })).toBeInTheDocument();
    expect(steps.getByText('http')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/operator/orgs/org_acme?ws=ws_1&run=run_1');
    expect(runs.getByRole('link', { name: 'run_1' })).toHaveAttribute('aria-current', 'page');
    expect(await axeViolations(document.body)).toEqual([]);
    // Each read once: opening a run doesn't read the lists again.
    await waitFor(() => {
      expect(view.calls.filter(isSupportRead)).toHaveLength(3);
    });
  });

  it('REQ-781: a run named in the address opens with its steps; one the grant no longer covers says so', async () => {
    const view = open(withGrant, '#/operator/orgs/org_acme?ws=ws_1&run=run_1');
    expect(await screen.findByRole('region', { name: 'Run steps' })).toBeInTheDocument();
    view.unmount();
    open(
      {
        ...withGrant,
        [`GET ${SUPPORT}workspaces/ws_1/runs/run_1`]: () =>
          apiError(404, 'not_found', 'Route not found'),
      },
      '#/operator/orgs/org_acme?ws=ws_1&run=run_1',
    );
    expect(
      await screen.findByText(/That run isn't in this organization, or support access has ended/),
    ).toBeInTheDocument();
  });

  it('REQ-781: a workspace switch never reads support data again', async () => {
    const user = userEvent.setup();
    const view = open({ ...withGrant, 'GET /me/orgs': () => json(200, MY_ORGS) });
    await pageHeading('Acme');
    await user.click(screen.getByRole('button', { name: 'Read under support access' }));
    expect(await screen.findByText(/Support access until/)).toBeInTheDocument();
    expect(supportReads(view.calls)).toBe(2);
    await user.click(await screen.findByRole('combobox', { name: /Ops \/ Alpha/ }));
    await user.click(await screen.findByRole('option', { name: /Bravo/ }));
    expect(await screen.findByRole('combobox', { name: /Ops \/ Bravo/ })).toBeInTheDocument();
    // Back on the org, the lists read before the switch are still there, unread.
    window.location.hash = '#/operator/orgs/org_acme';
    await pageHeading('Acme');
    await user.click(screen.getByRole('button', { name: 'Read under support access' }));
    expect(await screen.findByText(/Support access until/)).toBeInTheDocument();
    expect(supportReads(view.calls)).toBe(2);
  });

  it('REQ-781: window focus and a limits change never read support data again', async () => {
    const user = userEvent.setup();
    const view = open({
      ...withGrant,
      'PUT /operator/orgs/org_acme/limits': () =>
        json(200, { ...ACME, limits_override: { runs_per_month: 2000 } }),
    });
    await pageHeading('Acme');
    await user.click(screen.getByRole('button', { name: 'Read under support access' }));
    expect(await screen.findByText(/Support access until/)).toBeInTheDocument();
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    focusManager.setFocused(undefined);
    await user.click(screen.getByRole('button', { name: 'Edit override' }));
    const form = within(screen.getByRole('form', { name: 'Limits override' }));
    await user.selectOptions(form.getByLabelText('Runs a month: source'), 'set');
    await user.type(form.getByLabelText('Runs a month: value'), '2000');
    await user.click(form.getByRole('button', { name: 'Save override' }));
    expect(await screen.findByText('Limits saved.')).toBeInTheDocument();
    expect(supportReads(view.calls)).toBe(2);
    expect(screen.getByText(/Support access until/)).toBeInTheDocument();
  });

  it('REQ-781: Read again reads the lists and the open run again, only when pressed', async () => {
    const user = userEvent.setup();
    const view = open(withGrant, '#/operator/orgs/org_acme?ws=ws_1&run=run_1');
    expect(await screen.findByRole('region', { name: 'Run steps' })).toBeInTheDocument();
    await waitFor(() => {
      expect(supportReads(view.calls)).toBe(3);
    });
    const again = screen.getByRole('button', { name: 'Read again' });
    await user.click(again);
    await waitFor(() => {
      expect(supportReads(view.calls)).toBe(6);
    });
    await waitFor(() => {
      expect(again).toBeEnabled();
    });
  });

  it('REQ-781: with no grant, the operator is pointed to Admin > Access > Support access', async () => {
    const user = userEvent.setup();
    open();
    await pageHeading('Acme');
    await user.click(screen.getByRole('button', { name: 'Read under support access' }));
    expect(
      await screen.findByText(/grants it from Admin > Access > Support access\./),
    ).toBeInTheDocument();
  });
});

const ACTIVE: OperatorActiveGrant = {
  id: 'sgr_now',
  granted_by: 'usr_owner',
  scope: 'org_read_only',
  created_at: '2026-12-10T08:00:00.000Z',
  expires_at: UNTIL,
};
const HISTORY_BODY: SupportGrantHistory = {
  grants: [
    { ...ACTIVE, revoked_at: null, state: 'active' },
    {
      id: 'sgr_revoked',
      granted_by: 'usr_admin',
      scope: 'org_read_only',
      created_at: '2026-12-05T09:00:00.000Z',
      expires_at: '2026-12-06T09:00:00.000Z',
      revoked_at: '2026-12-05T12:00:00.000Z',
      state: 'revoked',
    },
    {
      id: 'sgr_old',
      granted_by: 'usr_owner',
      scope: 'org_read_only',
      created_at: '2026-11-20T09:00:00.000Z',
      expires_at: '2026-11-21T09:00:00.000Z',
      revoked_at: null,
      state: 'expired',
    },
  ],
};

describe('operator grant panel and history (REQ-781)', () => {
  it('REQ-781: the active grant panel shows who granted it, since when and until when', async () => {
    open({ [ORG]: () => json(200, { ...ACME, active_grant: ACTIVE }) });
    await pageHeading('Acme');
    const panel = within(screen.getByRole('region', { name: 'Active support grant' }));
    expect(panel.getByText('usr_owner')).toBeInTheDocument();
    expect(panel.getByTitle(`${ACTIVE.created_at} (UTC)`)).toBeInTheDocument();
    expect(panel.getByTitle(`${UNTIL} (UTC)`)).toBeInTheDocument();
    expect(panel.queryByText('No active grant.')).toBeNull();
  });

  it('REQ-781: without an active grant the panel says so', async () => {
    open();
    await pageHeading('Acme');
    const panel = within(screen.getByRole('region', { name: 'Active support grant' }));
    expect(panel.getByText('No active grant.')).toBeInTheDocument();
  });

  it("REQ-781: the grant history lists each grant's state, granter and times, newest first", async () => {
    open({ [HISTORY]: () => json(200, HISTORY_BODY) });
    await pageHeading('Acme');
    const table = within(await screen.findByRole('region', { name: 'Support grants' }));
    const rows = table.getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('cell')[0]?.textContent)).toEqual([
      'Active',
      'Revoked',
      'Expired',
    ]);
    const revoked = within(rows[1] ?? document.body);
    expect(revoked.getByText('usr_admin')).toBeInTheDocument();
    expect(revoked.getByTitle('2026-12-05T12:00:00.000Z (UTC)')).toBeInTheDocument();
    expect(within(rows[2] ?? document.body).getByText('Not revoked')).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-781: an org that never granted access shows an empty history', async () => {
    open();
    await pageHeading('Acme');
    expect(await screen.findByRole('region', { name: 'No grants yet' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Support grants' })).toBeNull();
  });

  it('REQ-781: the history is read on page open, while the support workflow and run reads still wait to be asked', async () => {
    const view = open({ ...withGrant, [HISTORY]: () => json(200, HISTORY_BODY) });
    await pageHeading('Acme');
    expect(await screen.findByRole('region', { name: 'Support grants' })).toBeInTheDocument();
    expect(view.calls.filter((c) => c.path === GRANTS)).toHaveLength(1);
    expect(supportReads(view.calls)).toBe(0);
    expect(screen.getByRole('button', { name: 'Read under support access' })).toBeInTheDocument();
  });
});
