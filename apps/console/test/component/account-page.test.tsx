// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Account } from '@relay/contract';
import { BroadcastChannel as NodeBroadcastChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const AT = '2026-12-01T10:00:00.000Z';
// The run event session renderSignedIn's session probe answers with.
const RUN_EVENT_SESSION = 'a'.repeat(64);
const ACCOUNT: Account = {
  id: 'usr_1',
  email: 'ops@example.com',
  display_name: 'Ops',
  email_verified: true,
  has_password: true,
  totp_enabled: false,
  totp_required: true,
  identities: [{ provider: 'github', email: 'ops@users.example.com', linked_at: AT }],
  sole_owner_of: [],
  created_at: AT,
};

function open(account: Account = ACCOUNT, routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/settings/account',
    routes: { 'GET /account': () => json(200, account), ...routes },
  });
}

const sent = (calls: Recorded[], method: string, path: string): unknown =>
  JSON.parse(calls.find((c) => c.method === method && c.path === path)?.body ?? 'null');

describe('v3 account settings (REQ-726)', () => {
  it('REQ-726: shows the email, sign-in methods and a two-step requirement', async () => {
    open();
    await pageHeading('Account');
    expect(await screen.findByText(/ops@example.com/)).toBeInTheDocument();
    expect(screen.getByText('(verified)')).toBeInTheDocument();
    expect(screen.getByText('GitHub: ops@users.example.com')).toBeInTheDocument();
    expect(screen.getByText(/requires it before your next team action/)).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-726: the user menu opens Account', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/', routes: { 'GET /account': () => json(200, ACCOUNT) } });
    await user.click(await screen.findByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Account' }));
    expect(await pageHeading('Account')).toBeInTheDocument();
  });

  it('REQ-726: renames, and changes the password with the current one', async () => {
    const user = userEvent.setup();
    const view = open(ACCOUNT, {
      'PATCH /account': () => json(200, { ...ACCOUNT, display_name: 'Ada' }),
      'POST /account/password': () => new Response(null, { status: 204 }),
    });
    const name = await screen.findByLabelText('Display name');
    await user.clear(name);
    await user.type(name, 'Ada');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByText('Name saved.')).toBeInTheDocument();
    expect(sent(view.calls, 'PATCH', '/account')).toEqual({ display_name: 'Ada' });
    // The user menu shows the new name without a sign-in.
    expect(await screen.findByRole('button', { name: 'Ada' })).toBeInTheDocument();

    const form = within(screen.getByRole('form', { name: 'Change password' }));
    const submit = form.getByRole('button', { name: 'Change password' });
    await user.type(form.getByLabelText('Current password'), 'old-password-1');
    await user.type(form.getByLabelText('New password'), 'short');
    expect(submit).toBeDisabled();
    await user.type(form.getByLabelText('New password'), '-but-long-now');
    await user.click(submit);
    expect(await screen.findByText('Password saved.')).toBeInTheDocument();
    expect(sent(view.calls, 'POST', '/account/password')).toEqual({
      current_password: 'old-password-1',
      new_password: 'short-but-long-now',
    });
  });

  it('REQ-726: a provider-only account sets a password without a current one', async () => {
    const user = userEvent.setup();
    const view = open(
      { ...ACCOUNT, has_password: false },
      { 'POST /account/password': () => new Response(null, { status: 204 }) },
    );
    const form = within(await screen.findByRole('form', { name: 'Set a password' }));
    expect(form.queryByLabelText('Current password')).toBeNull();
    await user.type(form.getByLabelText('New password'), 'a-long-new-password');
    await user.click(form.getByRole('button', { name: 'Set password' }));
    await screen.findByText('Password saved.');
    expect(sent(view.calls, 'POST', '/account/password')).toEqual({
      new_password: 'a-long-new-password',
    });
  });

  it('REQ-726: deletion waits while the user is an org’s only owner', async () => {
    open({ ...ACCOUNT, sole_owner_of: [{ org_id: 'org_1', name: 'Acme' }] });
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Organization members' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeDisabled();
  });

  it('REQ-726: deleting needs the email and a code, then signs out', async () => {
    const user = userEvent.setup();
    // The session's other tabs hear about it, as on sign-out.
    vi.stubGlobal('BroadcastChannel', NodeBroadcastChannel);
    const otherTab = new NodeBroadcastChannel(`relay-run-events:${RUN_EVENT_SESSION}`);
    const heard = vi.fn();
    otherTab.onmessage = heard;
    const view = open(
      { ...ACCOUNT, totp_enabled: true },
      { 'DELETE /account': () => new Response(null, { status: 204 }) },
    );
    await user.click(await screen.findByRole('button', { name: 'Delete account' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Delete your account?' }));
    const confirm = dialog.getByRole('button', { name: 'Delete account' });
    await user.type(dialog.getByLabelText('Email'), 'OPS@example.com');
    expect(confirm).toBeDisabled();
    await user.type(dialog.getByLabelText('Authenticator code'), '12345a6');
    await user.click(confirm);
    expect(await screen.findByRole('button', { name: /Sign in/ })).toBeInTheDocument();
    expect(sent(view.calls, 'DELETE', '/account')).toEqual({
      confirm_email: 'OPS@example.com',
      code: '123456',
    });
    try {
      await vi.waitFor(() => {
        expect(heard).toHaveBeenCalledWith(expect.objectContaining({ data: 'signed-out' }));
      });
    } finally {
      otherTab.close();
      vi.unstubAllGlobals();
    }
  });

  it('REQ-726: a refused deletion keeps the dialog open with the api words', async () => {
    const user = userEvent.setup();
    open(ACCOUNT, {
      'DELETE /account': () => apiError(400, 'validation_failed', 'The email does not match'),
    });
    await user.click(await screen.findByRole('button', { name: 'Delete account' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Delete your account?' }));
    await user.type(dialog.getByLabelText('Email'), 'ops@example.com');
    await user.click(dialog.getByRole('button', { name: 'Delete account' }));
    expect(await dialog.findByText(/The email does not match/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
  });

  it('REQ-726: an ownership that appeared since the page loaded points to Organization members', async () => {
    const user = userEvent.setup();
    let owns = false;
    open(ACCOUNT, {
      'GET /account': () =>
        json(
          200,
          owns ? { ...ACCOUNT, sole_owner_of: [{ org_id: 'org_1', name: 'Acme' }] } : ACCOUNT,
        ),
      'DELETE /account': () => {
        owns = true;
        return apiError(
          409,
          'sole_org_owner',
          'Make someone else an owner of each org and workspace you own alone, then delete the account',
        );
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Delete account' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'Delete your account?' }));
    await user.type(dialog.getByLabelText('Email'), 'ops@example.com');
    await user.click(dialog.getByRole('button', { name: 'Delete account' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent(/still the only owner/);
    expect(dialog.getByRole('link', { name: 'Organization members' })).toHaveAttribute(
      'href',
      '/#/settings/admin/org-members',
    );
    // The account is re-read, so the card behind the dialog lists the org and blocks deletion.
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeDisabled();
  });

  it('REQ-726: a refusal shows the api words; an older api says accounts are needed', async () => {
    const user = userEvent.setup();
    const view = open(ACCOUNT, {
      'PATCH /account': () => apiError(400, 'validation_failed', 'Display name is too long'),
    });
    const name = await screen.findByLabelText('Display name');
    await user.type(name, 'x');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByText(/Display name is too long/)).toBeInTheDocument();
    view.unmount();
    renderSignedIn({ hash: '#/settings/account' });
    expect(await screen.findByText(/need a Relay version with accounts/)).toBeInTheDocument();
  });
});
