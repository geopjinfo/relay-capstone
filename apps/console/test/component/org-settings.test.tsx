// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AccessPolicy, MyOrgs, OrgUsage } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { parseDomains } from '../../src/routes/org/access-policy-page.js';
import { formatUsage } from '../../src/routes/org/usage-page.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const MY_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_1',
      slug: 'acme',
      name: 'Acme',
      role: 'owner',
      personal: false,
      workspaces: [
        { id: 'ws_1', slug: 'prod', name: 'Production', role: 'owner', archived: false },
        { id: 'ws_2', slug: 'stage', name: 'Staging', role: 'admin', archived: false },
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};
const USAGE: OrgUsage = {
  plan: 'team',
  period_start: '2026-12-01T00:00:00.000Z',
  period_end: '2027-01-01T00:00:00.000Z',
  counted_at: '2026-12-09T22:00:00.000Z',
  lines: [
    {
      metric: 'runs',
      used: 8_500,
      limit: 10_000,
      by_workspace: [
        { workspace_id: 'ws_1', used: 8_000 },
        { workspace_id: 'ws_2', used: 500 },
      ],
    },
    { metric: 'ai_spend_micros', used: 12_340_000, limit: 10_000_000, by_workspace: [] },
    { metric: 'members', used: 4, limit: null, by_workspace: [] },
  ],
};
const POLICY: AccessPolicy = {
  mode: 'invite_only',
  domains: [],
  domain_status: [],
  default_role: 'viewer',
  locked_by_env: false,
  sso: { provider: 'oidc', issuer: 'https://id.acme.io', enforced: false },
  updated_at: null,
};

function open(page: string, routes: Record<string, Responder>) {
  return renderSignedIn({ hash: `#/settings/admin/${page}`, routes });
}

const body = (calls: Recorded[], method: string): unknown =>
  JSON.parse(calls.find((c) => c.method === method)?.body ?? 'null');

describe('v3 usage and limits (REQ-755)', () => {
  it('REQ-755: shows each metric against its limit, warns at 80% and stops at 100%', async () => {
    const view = open('usage', {
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/usage': () => json(200, USAGE),
    });
    await pageHeading('Usage and limits');
    const runs = within(await screen.findByRole('region', { name: 'Runs' }));
    expect(runs.getByText('8,500 of 10,000')).toBeInTheDocument();
    expect(runs.getByRole('meter', { name: 'Runs used' })).toHaveAttribute('value', '8500');
    expect(runs.getByText(/Over 80% of the limit/)).toBeInTheDocument();
    expect(runs.getByText('Production')).toBeInTheDocument();
    const spend = within(screen.getByRole('region', { name: 'AI spend' }));
    expect(spend.getByText('$12.34 of $10.00')).toBeInTheDocument();
    expect(spend.getByText('At the limit now.')).toBeInTheDocument();
    const members = within(screen.getByRole('region', { name: 'Members' }));
    expect(members.getByText('4 (no limit)')).toBeInTheDocument();
    expect(members.queryByRole('meter')).not.toBeInTheDocument();
    expect(view.calls.some((c) => c.path === '/orgs/acme/usage')).toBe(true);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-755: each limited line says what happens at 100%', async () => {
    const usage: OrgUsage = {
      ...USAGE,
      lines: [
        { metric: 'runs', used: 1, limit: 10, by_workspace: [] },
        { metric: 'steps', used: 1, limit: 10, by_workspace: [] },
        { metric: 'ai_spend_micros', used: 1, limit: 10, by_workspace: [] },
        { metric: 'members', used: 1, limit: 10, by_workspace: [] },
        { metric: 'workspaces', used: 1, limit: 10, by_workspace: [] },
        { metric: 'workflows', used: 1, limit: 10, by_workspace: [] },
        { metric: 'storage_bytes', used: 1, limit: 10, by_workspace: [] },
      ],
    };
    open('usage', {
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/usage': () => json(200, usage),
    });
    await pageHeading('Usage and limits');
    expect(
      await screen.findByText(
        'At the limit, new runs are refused until the next UTC month. Runs already going finish.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Shown for reference; steps aren't held to the limit yet."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "At the limit, AI steps on Relay's key fail until the next UTC month. Steps on your own key keep running.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "At the limit, invites can't be sent or accepted until someone is removed or the plan grows.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('At the limit, no new workspace can be made. Archived ones still count.'),
    ).toBeInTheDocument();
    expect(screen.getByText('At the limit, no new workflow can be made.')).toBeInTheDocument();
    expect(
      screen.getByText("Shown for reference; storage isn't held to the limit yet."),
    ).toBeInTheDocument();
  });

  it('REQ-755: numbers no rollup has counted read as counted live', async () => {
    open('usage', {
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/usage': () => json(200, { ...USAGE, counted_at: null }),
    });
    await screen.findByRole('region', { name: 'Runs' });
    expect(screen.getByText(/Counted live\./)).toBeInTheDocument();
  });

  it('REQ-755: an api without org plans says so instead of failing', async () => {
    open('usage', {});
    expect(await screen.findByText(/doesn't offer them yet/)).toBeInTheDocument();
  });

  it('REQ-755: amounts read in their own unit', () => {
    expect(formatUsage('ai_spend_micros', 1_500_000)).toBe('$1.50');
    expect(formatUsage('storage_bytes', 3 * 1024 ** 3)).toBe('3.0 GB');
    expect(formatUsage('storage_bytes', 5 * 1024 ** 2)).toBe('5.0 MB');
    expect(formatUsage('steps', 12_345)).toBe('12,345');
  });
});

describe('v3 sign-in and access policy (REQ-729)', () => {
  it('REQ-729: switches to allowed domains and saves the cleaned list', async () => {
    const user = userEvent.setup();
    const view = open('access', {
      'GET /settings/access': () => json(200, POLICY),
      'PUT /settings/access': (call) => {
        const write: unknown = JSON.parse(call.body ?? '{}');
        return json(200, { ...POLICY, ...(typeof write === 'object' ? write : {}) });
      },
    });
    await pageHeading('Sign-in and access');
    await user.click(await screen.findByRole('radio', { name: /Allowed email domains/ }));
    await user.type(screen.getByLabelText('Domains'), 'Acme.io, acme.co.uk');
    await user.selectOptions(screen.getByLabelText('Role for people who join this way'), 'editor');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(body(view.calls, 'PUT')).toEqual({
      mode: 'allowed_domains',
      domains: ['acme.io', 'acme.co.uk'],
      default_role: 'editor',
    });
    expect(screen.getByRole('region', { name: 'Single sign-on' })).toHaveTextContent(
      'https://id.acme.io',
    );
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-729: the join modes are cards and allowed domains show as chips', async () => {
    const user = userEvent.setup();
    open('access', { 'GET /settings/access': () => json(200, POLICY) });
    await pageHeading('Sign-in and access');
    const allowed = await screen.findByRole('radio', { name: /Allowed email domains/ });
    const allowedCard = allowed.closest('label');
    if (allowedCard === null) throw new Error('allowed_domains radio has no label');
    expect(allowedCard).toHaveClass(
      'grid',
      'grid-cols-[auto_1fr]',
      'rounded-control',
      'border',
      'border-border',
      'p-3',
      'cursor-pointer',
      'has-[:checked]:border-accent',
      'has-[:checked]:bg-accent/5',
      'has-[:focus-visible]:outline-2',
    );
    await user.click(allowed);
    await user.type(screen.getByLabelText('Domains'), 'Acme.io, acme.co.uk');
    const chips = within(screen.getByRole('list', { name: 'Domains that can join' }));
    expect(chips.getByText('acme.io')).toHaveClass(
      'rounded-control',
      'border',
      'border-border',
      'px-2',
      'py-0.5',
      'text-sm',
      'font-mono',
    );
    expect(chips.getByText('acme.co.uk')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Domains'));
    await user.type(screen.getByLabelText('Domains'), 'https://acme.io');
    expect(screen.queryByRole('list', { name: 'Domains that can join' })).not.toBeInTheDocument();
  });

  it('REQ-729: a bad domain or an empty list is caught before saving', async () => {
    const user = userEvent.setup();
    const view = open('access', { 'GET /settings/access': () => json(200, POLICY) });
    await user.click(await screen.findByRole('radio', { name: /Allowed email domains/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/List at least one domain/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Domains'), 'https://acme.io');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/isn't a domain like example.com/)).toBeInTheDocument();
    // The problem is tied to the field, which takes focus.
    const domains = screen.getByRole('textbox', { name: 'Domains' });
    expect(domains).toHaveAttribute('aria-invalid', 'true');
    expect(domains).toHaveAccessibleDescription(/isn't a domain like example.com/);
    expect(domains).toHaveFocus();
    expect(view.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it('REQ-729: a hidden domain list never blocks another mode, and Saved clears on the next edit', async () => {
    const user = userEvent.setup();
    const view = open('access', {
      'GET /settings/access': () => json(200, POLICY),
      'PUT /settings/access': () => json(200, { ...POLICY, mode: 'anyone' }),
      'GET /audit': () => json(200, { items: [], next_cursor: null }),
    });
    await user.click(await screen.findByRole('radio', { name: /Allowed email domains/ }));
    await user.type(screen.getByLabelText('Domains'), 'not a domain');
    await user.click(screen.getByRole('radio', { name: /^Anyone/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(body(view.calls, 'PUT')).toEqual({
      mode: 'anyone',
      domains: [],
      default_role: 'viewer',
    });
    await user.selectOptions(screen.getByLabelText('Role for people who join this way'), 'editor');
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
  });

  it('REQ-729: saving the policy refreshes the audit log', async () => {
    const user = userEvent.setup();
    const view = open('access', {
      'GET /settings/access': () => json(200, POLICY),
      'PUT /settings/access': () => json(200, { ...POLICY, mode: 'anyone' }),
    });
    view.queryClient.setQueryData(['audit', 'list', ''], { items: [] });
    await user.click(await screen.findByRole('radio', { name: /^Anyone/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    expect(view.queryClient.getQueryState(['audit', 'list', ''])?.isInvalidated).toBe(true);
  });

  it('REQ-729: a graded install says the policy is a production setting', async () => {
    renderSignedIn({
      hash: '#/settings/admin/access',
      routes: { 'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }) },
    });
    expect(
      await screen.findByText('Sign-in and access settings are available in production.'),
    ).toBeInTheDocument();
  });

  it('REQ-729: a policy set from env is read-only, and an older api says people join by invite', async () => {
    const locked = open('access', {
      'GET /settings/access': () => json(200, { ...POLICY, locked_by_env: true }),
    });
    expect(await screen.findByText(/sets the policy from its environment/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Invite only/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    locked.unmount();
    open('access', { 'GET /settings/access': () => apiError(404, 'not_found', 'no route') });
    expect(await screen.findByText(/people join by invite/)).toBeInTheDocument();
  });

  it('REQ-729: domains parse one per line or comma-separated, each once', () => {
    expect(parseDomains(' A.com\nb.io, c.org ')).toEqual({
      domains: ['a.com', 'b.io', 'c.org'],
      problem: null,
    });
    expect(parseDomains('a.com a.com').problem).toBe('List each domain once.');
    expect(parseDomains('*.a.com').problem).toMatch(/isn't a domain/);
  });
});
