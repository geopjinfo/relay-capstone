// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs, OrgMembers } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const AT = '2026-12-16T10:00:00.000Z';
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
        { id: 'ws_2', slug: 'old', name: 'Old', role: 'owner', archived: true },
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};
const MEMBERS: OrgMembers = {
  current_user_id: 'usr_1',
  members: [
    {
      user_id: 'usr_1',
      email: 'ada@acme.io',
      display_name: 'Ada',
      org_role: 'owner',
      workspaces: [{ workspace_id: 'ws_1', role: 'owner' }],
      totp_enabled: true,
      joined_at: AT,
    },
    {
      user_id: 'usr_2',
      email: 'grace@acme.io',
      display_name: null,
      org_role: 'member',
      workspaces: [{ workspace_id: 'ws_1', role: 'editor' }],
      totp_enabled: false,
      joined_at: AT,
    },
  ],
  invites: [
    {
      id: 'inv_1',
      email: 'linus@acme.io',
      org_role: 'member',
      workspaces: [],
      invited_by: 'Ada',
      expires_at: AT,
      created_at: AT,
    },
  ],
};

function open(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/settings/admin/org-members',
    routes: {
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/members': () => json(200, MEMBERS),
      ...routes,
    },
  });
}

const sent = (calls: Recorded[], method: string, path: string): unknown =>
  JSON.parse(calls.find((c) => c.method === method && c.path === path)?.body ?? 'null');

describe('v3 organization members (REQ-732, REQ-733)', () => {
  it('REQ-733: lists members with org role, workspace access and two-step, and pending invites', async () => {
    open();
    await pageHeading('Organization members');
    const roster = within(await screen.findByRole('region', { name: 'Members and invites' }));
    expect(roster.getByText('Ada (you)')).toBeInTheDocument();
    expect(roster.getByText('Production (editor)')).toBeInTheDocument();
    expect(
      roster.getByRole('combobox', { name: 'Organization role for grace@acme.io' }),
    ).toHaveValue('member');
    // Nobody changes the owner's role or their own from here.
    expect(roster.queryByRole('combobox', { name: /ada@acme.io/ })).not.toBeInTheDocument();
    expect(roster.getByText('Pending')).toBeInTheDocument();
    expect(roster.getByText(/Invited by Ada, expires/)).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-732: invites with an org role and workspace roles, skipping archived workspaces', async () => {
    const user = userEvent.setup();
    const view = open({ 'POST /orgs/acme/invites': () => json(201, MEMBERS.invites[0]) });
    const form = within(await screen.findByRole('form', { name: 'Invite to the organization' }));
    expect(form.queryByText('Old')).not.toBeInTheDocument();
    await user.type(form.getByLabelText('Email'), 'linus@acme.io');
    await user.selectOptions(form.getByLabelText('Organization role'), 'admin');
    await user.selectOptions(form.getByLabelText('Production'), 'approver');
    await user.click(form.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByText('Invite sent.')).toBeInTheDocument();
    expect(form.getByLabelText('Email')).toHaveValue('');
    expect(sent(view.calls, 'POST', '/orgs/acme/invites')).toEqual({
      email: 'linus@acme.io',
      org_role: 'admin',
      workspaces: [{ workspace_id: 'ws_1', role: 'approver' }],
    });
  });

  it('REQ-732: a refused invite keeps what was typed', async () => {
    const user = userEvent.setup();
    open({
      'POST /orgs/acme/invites': () =>
        apiError(409, 'conflict', 'linus@acme.io is already invited'),
    });
    const form = within(await screen.findByRole('form', { name: 'Invite to the organization' }));
    await user.type(form.getByLabelText('Email'), 'linus@acme.io');
    await user.selectOptions(form.getByLabelText('Organization role'), 'admin');
    await user.click(form.getByRole('button', { name: 'Send invite' }));
    expect(await screen.findByText(/already invited/)).toBeInTheDocument();
    expect(form.getByLabelText('Email')).toHaveValue('linus@acme.io');
    expect(form.getByLabelText('Organization role')).toHaveValue('admin');
  });

  it('REQ-732: each pending invite shows how much of its life is left', async () => {
    open();
    const meter = await screen.findByRole('meter', {
      name: 'Time left on the invite for linus@acme.io',
    });
    expect(Number(meter.getAttribute('max'))).toBeGreaterThan(0);
    expect(Number(meter.getAttribute('value'))).toBeLessThanOrEqual(
      Number(meter.getAttribute('max')),
    );
  });

  it('REQ-732: revokes a pending invite', async () => {
    const user = userEvent.setup();
    const view = open({
      'DELETE /orgs/acme/invites/inv_1': () => new Response(null, { status: 204 }),
    });
    await user.click(
      await screen.findByRole('button', { name: /Revoke\s*invite for linus@acme.io/ }),
    );
    expect(await screen.findByText('Invite revoked.')).toBeInTheDocument();
    expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true);
  });

  it('REQ-733: changes a role, and removing a member asks first', async () => {
    const user = userEvent.setup();
    const view = open({
      'PATCH /orgs/acme/members/usr_2': () => json(200, MEMBERS.members[1]),
      'DELETE /orgs/acme/members/usr_2': () => new Response(null, { status: 204 }),
    });
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Organization role for grace@acme.io' }),
      'admin',
    );
    expect(await screen.findByText('Role saved.')).toBeInTheDocument();
    expect(sent(view.calls, 'PATCH', '/orgs/acme/members/usr_2')).toEqual({ org_role: 'admin' });
    // Each row's buttons say whose row they act on.
    await user.click(screen.getByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText(/API keys here stop working/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Remove member' }));
    expect(await screen.findByText('Member removed.')).toBeInTheDocument();
  });

  it('REQ-733: only the owner can hand over ownership, after typing the email', async () => {
    const user = userEvent.setup();
    const view = open({ 'POST /orgs/acme/transfer': () => new Response(null, { status: 204 }) });
    await user.click(await screen.findByRole('button', { name: /^Make owner:\s*grace@acme.io$/ }));
    const dialog = within(await screen.findByRole('alertdialog'));
    const confirm = dialog.getByRole('button', { name: 'Transfer ownership' });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    await user.type(dialog.getByRole('textbox'), 'grace@acme.io');
    await user.click(confirm);
    expect(await screen.findByText('Ownership transferred.')).toBeInTheDocument();
    expect(sent(view.calls, 'POST', '/orgs/acme/transfer')).toEqual({ user_id: 'usr_2' });
    // The old owner's own role changed, so the org list is read again.
    await waitFor(() => {
      expect(view.calls.filter((c) => c.path === '/me/orgs').length).toBeGreaterThan(1);
    });
  });

  it('REQ-733: a refusal shows the api words; an older api points to Members', async () => {
    const user = userEvent.setup();
    const view = open({
      'DELETE /orgs/acme/invites/inv_1': () =>
        apiError(403, 'forbidden', 'An organization owner or admin is required'),
    });
    await user.click(
      await screen.findByRole('button', { name: /Revoke\s*invite for linus@acme.io/ }),
    );
    expect(
      await screen.findByText(/An organization owner or admin is required/),
    ).toBeInTheDocument();
    view.unmount();
    renderSignedIn({ hash: '#/settings/admin/org-members' });
    expect(await screen.findByText(/manage people in Members/)).toBeInTheDocument();
  });
});
