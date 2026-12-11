// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs, OrgMemberRemoval, OrgMembers } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { endRemovalUndos } from '../../src/hooks/use-org-settings.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const AT = '2026-12-16T10:00:00.000Z';
/** The fixture with its first org changed. */
function withFirstOrg(base: MyOrgs, change: Partial<MyOrgs['orgs'][number]>): MyOrgs {
  const [first, ...rest] = base.orgs;
  if (first === undefined) throw new Error('fixture has no org');
  return { ...base, orgs: [{ ...first, ...change }, ...rest] };
}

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
afterEach(() => {
  endRemovalUndos();
  vi.restoreAllMocks();
});

function removal(over: Partial<OrgMemberRemoval> = {}): OrgMemberRemoval {
  return {
    user_id: 'usr_2',
    blocked: null,
    api_keys: 2,
    approvals: { named: 0, stalled: 0, voted: 0 },
    undo_seconds: 900,
    ...over,
  };
}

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

function open(routes: Record<string, Responder> = {}, orgs: MyOrgs = MY_ORGS) {
  return renderSignedIn({
    hash: '#/settings/admin/org-members',
    routes: {
      'GET /me/orgs': () => json(200, orgs),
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

  it('REQ-734: a personal org owner can make it a team and the org list is read again', async () => {
    const user = userEvent.setup();
    const personal = withFirstOrg(MY_ORGS, { personal: true });
    const team = withFirstOrg(MY_ORGS, { personal: false });
    let reads = 0;
    const view = open(
      {
        'GET /me/orgs': () => json(200, reads++ === 0 ? personal : team),
        'GET /slugs/check?kind=org&slug=acme': () =>
          json(200, { slug: 'acme', available: false, reason: 'taken' }),
        'PATCH /orgs/acme': () => new Response(null, { status: 204 }),
      },
      personal,
    );
    const card = within(await screen.findByRole('form', { name: 'Make this a team' }));
    expect(
      card.getByText(/Once someone joins, owners and admins need two-step sign-in/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('form', { name: 'Invite to the organization' }),
    ).not.toBeInTheDocument();
    await user.click(card.getByRole('button', { name: 'Make it a team' }));
    await waitFor(() => {
      expect(view.calls.filter((c) => c.path === '/me/orgs').length).toBeGreaterThan(1);
    });
    expect(sent(view.calls, 'PATCH', '/orgs/acme')).toEqual({
      name: 'Acme',
      slug: 'acme',
      personal: false,
    });
    expect(
      await screen.findByRole('form', { name: 'Invite to the organization' }),
    ).toBeInTheDocument();
  });

  it('REQ-734: the make-team card stays with the api error', async () => {
    const user = userEvent.setup();
    const personal = withFirstOrg(MY_ORGS, { personal: true });
    open(
      {
        'GET /slugs/check?kind=org&slug=acme': () =>
          json(200, { slug: 'acme', available: false, reason: 'taken' }),
        'PATCH /orgs/acme': () => apiError(400, 'invalid_request', 'change at least one field'),
      },
      personal,
    );
    const card = within(await screen.findByRole('form', { name: 'Make this a team' }));
    await user.click(card.getByRole('button', { name: 'Make it a team' }));
    expect(await card.findByText(/change at least one field/)).toBeInTheDocument();
    expect(
      screen.queryByRole('form', { name: 'Invite to the organization' }),
    ).not.toBeInTheDocument();
  });

  it.each(['admin', 'member'] as const)(
    'REQ-734: a %s of a personal org does not see the make-team card',
    async (role) => {
      open({}, withFirstOrg(MY_ORGS, { personal: true, role }));
      await pageHeading('Organization members');
      expect(
        await screen.findByText(
          'Only the owner can make this personal organization a team and invite people.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole('form', { name: 'Make this a team' })).not.toBeInTheDocument();
    },
  );

  it('REQ-734: the make-team card checks a new address before sending', async () => {
    const user = userEvent.setup();
    const view = open(
      {
        'GET /slugs/check?kind=org&slug=acme': () =>
          json(200, { slug: 'acme', available: false, reason: 'taken' }),
        'GET /slugs/check?kind=org&slug=taken-one': () =>
          json(200, { slug: 'taken-one', available: false, reason: 'taken' }),
      },
      withFirstOrg(MY_ORGS, { personal: true }),
    );
    const card = within(await screen.findByRole('form', { name: 'Make this a team' }));
    const address = card.getByRole('textbox', { name: 'Address' });
    await user.clear(address);
    await user.type(address, 'taken-one');
    expect(await card.findByText('That address is taken.')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Make it a team' })).toBeDisabled();
    expect(view.calls.some((c) => c.method === 'PATCH')).toBe(false);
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

  it('REQ-733: the roster and the invite form sit in titled panels', async () => {
    open();
    await pageHeading('Organization members');
    const roster = await screen.findByRole('region', { name: 'Members and invites' });
    const panel = roster.closest<HTMLElement>('[data-panel]');
    expect(panel).toHaveAccessibleName('Members');
    expect(
      within(panel ?? document.createElement('div')).getByText(/\d+ (people|person)/),
    ).toBeInTheDocument();
    const invite = screen.getByRole('form', { name: 'Invite to the organization' });
    expect(invite.closest('[data-panel]')).toHaveAccessibleName('Invite people');
  });

  it('REQ-733: changes a role, and removing a member asks first', async () => {
    const user = userEvent.setup();
    const view = open({
      'PATCH /orgs/acme/members/usr_2': () => json(200, MEMBERS.members[1]),
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal()),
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
    expect(dialog.getByText('2 API keys of theirs here stop working.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Remove member' }));
    expect(await screen.findByText('Removed grace@acme.io.')).toBeInTheDocument();
  });

  it('REQ-733: the remove confirm counts the approvals it leaves waiting', async () => {
    const user = userEvent.setup();
    open({
      'GET /orgs/acme/members/usr_2/removal': () =>
        json(200, removal({ api_keys: 1, approvals: { named: 3, stalled: 1, voted: 2 } })),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'grace@acme.io loses every workspace in this organization. Their workflows and runs stay.',
      '1 API key of theirs here stops working.',
      "3 waiting approvals name them, and they can't decide it any more.",
      "1 approval can't finish without them: the other people named can't reach the count.",
      'Their votes on 2 waiting approvals stay counted.',
      'You can undo this for 15 minutes, until someone else is removed.',
    ]);
    expect(await axeViolations(screen.getByRole('alertdialog'))).toEqual([]);
  });

  it("REQ-733: a member the api won't let go gets the reason, not a confirm", async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal({ blocked: 'last_owner' })),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    expect(
      await screen.findByText(
        'grace@acme.io is the only owner of a workspace here. Give that workspace another owner first.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(view.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('REQ-733: Undo puts a removed member back, and focus moves to it', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal()),
      'DELETE /orgs/acme/members/usr_2': () => new Response(null, { status: 204 }),
      'POST /orgs/acme/members/usr_2/restore': () => json(200, MEMBERS.members[1]),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove member' }),
    );
    const undo = await screen.findByRole('button', { name: /^Undo\s*removing grace@acme.io$/ });
    await waitFor(() => {
      expect(undo).toHaveFocus();
    });
    await user.click(undo);
    expect(
      await screen.findByText('grace@acme.io is back, with their roles and API keys.'),
    ).toBeInTheDocument();
    expect(view.calls.some((c) => c.method === 'POST' && c.path.endsWith('/restore'))).toBe(true);
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
  });

  it('REQ-733: the undo window starts at the removal, not when the confirm opened', async () => {
    const user = userEvent.setup();
    const t0 = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const view = open({
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal()),
      'DELETE /orgs/acme/members/usr_2': () => new Response(null, { status: 204 }),
      'POST /orgs/acme/members/usr_2/restore': () => json(200, MEMBERS.members[1]),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    const dialog = within(await screen.findByRole('alertdialog'));
    // The confirm sits open for 16 minutes, longer than the 15-minute window.
    clock.mockReturnValue(t0 + 16 * 60_000);
    await user.click(dialog.getByRole('button', { name: 'Remove member' }));
    await user.click(await screen.findByRole('button', { name: /^Undo/ }));
    await waitFor(() => {
      expect(view.calls.some((c) => c.method === 'POST' && c.path.endsWith('/restore'))).toBe(true);
    });
    expect(screen.queryByText(/has passed/)).not.toBeInTheDocument();
  });

  it('REQ-733: the Undo offer outlives leaving the page', async () => {
    const user = userEvent.setup();
    const first = open({
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal()),
      'DELETE /orgs/acme/members/usr_2': () => new Response(null, { status: 204 }),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove member' }),
    );
    await screen.findByRole('button', { name: /^Undo/ });
    first.unmount();
    open({});
    expect(
      await screen.findByRole('button', { name: /^Undo\s*removing grace@acme.io$/ }),
    ).toBeInTheDocument();
  });

  it('REQ-733: a member already back ends the Undo offer', async () => {
    const user = userEvent.setup();
    open({
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal()),
      'DELETE /orgs/acme/members/usr_2': () => new Response(null, { status: 204 }),
      'POST /orgs/acme/members/usr_2/restore': () =>
        apiError(409, 'already_member', 'They are a member again'),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove member' }),
    );
    await user.click(await screen.findByRole('button', { name: /^Undo/ }));
    expect(await screen.findByText(/a member again/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
  });

  it('REQ-733: an Undo that comes too late says so and stops offering', async () => {
    const user = userEvent.setup();
    open({
      'GET /orgs/acme/members/usr_2/removal': () => json(200, removal()),
      'DELETE /orgs/acme/members/usr_2': () => new Response(null, { status: 204 }),
      'POST /orgs/acme/members/usr_2/restore': () =>
        apiError(404, 'not_found', 'There is no removal of this member to undo'),
    });
    await user.click(await screen.findByRole('button', { name: /^Remove\s*grace@acme.io$/ }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove member' }),
    );
    await user.click(await screen.findByRole('button', { name: /^Undo/ }));
    expect(await screen.findByText(/no removal of this member to undo/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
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
