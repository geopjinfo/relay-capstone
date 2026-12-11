// @vitest-environment jsdom
import '../support/dom.js';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Account } from '@relay/contract';
import { BroadcastChannel as NodeBroadcastChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';
import { markFreshSignIn } from '../../src/app/fresh-sign-in.js';
import type * as FreshSignIn from '../../src/app/fresh-sign-in.js';

// Watched, not replaced: Link must not count as a new sign-in for the org picker.
vi.mock('../../src/app/fresh-sign-in.js', async (importOriginal) => {
  const real = await importOriginal<typeof FreshSignIn>();
  return { ...real, markFreshSignIn: vi.fn(real.markFreshSignIn) };
});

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
    expect(await screen.findByText('Account · ops@example.com')).toBeInTheDocument();
    expect(screen.getByText(/^ops@example.com/, { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('(verified)')).toBeInTheDocument();
    expect(screen.getByText('GitHub: ops@users.example.com')).toBeInTheDocument();
    expect(
      screen.getByText(/an organization you share with others, asks for it/),
    ).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-726: frames account settings in preview panels', async () => {
    open();
    await pageHeading('Account');
    expect(await screen.findByText('Account · ops@example.com')).toBeInTheDocument();
    expect(screen.getByText('Applies everywhere you sign in.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Profile' })).toHaveAttribute('data-panel', '');
    expect(screen.getByRole('region', { name: 'Password and two-step sign-in' })).toHaveAttribute(
      'data-panel',
      '',
    );
    expect(screen.getByRole('region', { name: 'Sign-in methods' })).toHaveAttribute(
      'data-panel',
      '',
    );
    expect(screen.getByRole('region', { name: 'Delete account' })).toHaveAttribute(
      'data-panel',
      '',
    );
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

const ENROLMENT = {
  secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
  otpauth_uri: 'otpauth://totp/Relay:ops%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
  // Ten minutes from the test's own clock, so the set-up is never lapsed by accident.
  expires_at: new Date(Date.now() + 600_000).toISOString(),
};

describe('v3 two-step sign-in on Account (REQ-725)', () => {
  it('REQ-725: sets up with the password, shows the key once and turns on with a code', async () => {
    const user = userEvent.setup();
    let enabled = false;
    const view = renderSignedIn({
      hash: '#/settings/account',
      routes: {
        'GET /account': () => json(200, { ...ACCOUNT, totp_enabled: enabled }),
        'POST /account/totp': () => json(201, ENROLMENT),
        'POST /account/totp/confirm': () => {
          enabled = true;
          return new Response(null, { status: 204 });
        },
      },
    });
    const setup = within(await screen.findByRole('form', { name: 'Set up two-step' }));
    await user.type(setup.getByLabelText('Current password'), 'my-password-1');
    await user.click(setup.getByRole('button', { name: 'Set up two-step' }));
    const confirm = within(await screen.findByRole('form', { name: 'Confirm two-step' }));
    // Focus moves to the new step, so a screen reader hears that the key appeared.
    expect(confirm.getByText('Finish setting up two-step')).toHaveFocus();
    expect(confirm.getByText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP')).toBeInTheDocument();
    expect(confirm.getByText(/Finish by/)).toBeInTheDocument();
    expect(confirm.getByRole('link', { name: 'open it in the app' })).toHaveAttribute(
      'href',
      ENROLMENT.otpauth_uri,
    );
    expect(confirm.getByRole('img', { name: /QR code to add Relay/ })).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
    const turnOn = confirm.getByRole('button', { name: 'Turn on two-step' });
    expect(turnOn).toBeDisabled();
    await user.type(confirm.getByLabelText('Code from the app'), '123 456');
    await user.click(turnOn);
    // This account shares an org, so once on it stays on; focus lands on the card's heading.
    expect(await screen.findByText(/it has to stay on/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Two-step sign-in' })).toHaveFocus();
    // The key is gone once the app has it.
    expect(screen.queryByText(/JBSW Y3DP/)).toBeNull();
    expect(screen.queryByRole('img', { name: /QR code/ })).toBeNull();
    expect(sent(view.calls, 'POST', '/account/totp')).toEqual({ password: 'my-password-1' });
    expect(sent(view.calls, 'POST', '/account/totp/confirm')).toEqual({ code: '123456' });
  });

  it('REQ-725: a wrong password or code shows why, and a lockout says to wait', async () => {
    const user = userEvent.setup();
    open(ACCOUNT, {
      'POST /account/totp': () => apiError(400, 'password_incorrect', 'The password is not right'),
    });
    const setup = within(await screen.findByRole('form', { name: 'Set up two-step' }));
    await user.type(setup.getByLabelText('Current password'), 'wrong');
    await user.click(setup.getByRole('button', { name: 'Set up two-step' }));
    expect(await setup.findByRole('alert')).toHaveTextContent('The password is not right');
    cleanup();
    open(ACCOUNT, {
      'POST /account/totp': () => json(201, ENROLMENT),
      'POST /account/totp/confirm': () =>
        apiError(429, 'rate_limited', 'Too many attempts', { 'retry-after': '600' }),
    });
    const again = within(await screen.findByRole('form', { name: 'Set up two-step' }));
    await user.type(again.getByLabelText('Current password'), 'my-password-1');
    await user.click(again.getByRole('button', { name: 'Set up two-step' }));
    await user.type(await screen.findByLabelText('Code from the app'), '000000');
    await user.click(screen.getByRole('button', { name: 'Turn on two-step' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Wait a few minutes');
  });

  it('REQ-725: turns off with a current code, and a shared org keeps it on', async () => {
    const user = userEvent.setup();
    let refuse = true;
    const view = open(
      { ...ACCOUNT, totp_enabled: true, totp_required: false },
      {
        'DELETE /account/totp': () =>
          refuse
            ? apiError(
                409,
                'totp_required',
                'An org you belong to has other members, so TOTP stays on',
              )
            : new Response(null, { status: 204 }),
      },
    );
    const off = within(await screen.findByRole('form', { name: 'Turn off two-step' }));
    await user.type(off.getByLabelText('Current code, to turn it off'), '123456');
    await user.click(off.getByRole('button', { name: 'Turn off two-step' }));
    expect(await off.findByRole('alert')).toHaveTextContent('so TOTP stays on');
    refuse = false;
    await user.type(off.getByLabelText('Current code, to turn it off'), '654321');
    await user.click(off.getByRole('button', { name: 'Turn off two-step' }));
    await waitFor(() => {
      expect(sent(view.calls, 'DELETE', '/account/totp')).toEqual({ code: '123456' });
      expect(view.calls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
    });
  });

  it('REQ-725: turning off re-reads the account and the card offers set-up again', async () => {
    const user = userEvent.setup();
    let enabled = true;
    open(
      { ...ACCOUNT, totp_enabled: true, totp_required: false },
      {
        'GET /account': () =>
          json(200, { ...ACCOUNT, totp_enabled: enabled, totp_required: false }),
        'DELETE /account/totp': () => {
          enabled = false;
          return new Response(null, { status: 204 });
        },
      },
    );
    const off = within(await screen.findByRole('form', { name: 'Turn off two-step' }));
    await user.type(off.getByLabelText('Current code, to turn it off'), '123-456');
    await user.click(off.getByRole('button', { name: 'Turn off two-step' }));
    expect(await screen.findByRole('form', { name: 'Set up two-step' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Two-step sign-in' })).toHaveFocus();
  });

  it('REQ-725: the key is kept by the form alone, and Cancel drops it and returns to the password', async () => {
    const user = userEvent.setup();
    const view = open(ACCOUNT, { 'POST /account/totp': () => json(201, ENROLMENT) });
    const setup = within(await screen.findByRole('form', { name: 'Set up two-step' }));
    await user.type(setup.getByLabelText('Current password'), 'my-password-1');
    await user.click(setup.getByRole('button', { name: 'Set up two-step' }));
    await screen.findByRole('form', { name: 'Confirm two-step' });
    // Neither the secret nor the password is anywhere in the query client's caches.
    const cached = JSON.stringify([
      view.queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
      view.queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ]);
    expect(cached).not.toContain(ENROLMENT.secret);
    expect(cached).not.toContain('my-password-1');
    expect(screen.getByRole('img', { name: /QR code/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/JBSW Y3DP/)).toBeNull();
    expect(screen.queryByRole('img', { name: /QR code/ })).toBeNull();
    expect(
      within(await screen.findByRole('form', { name: 'Set up two-step' })).getByLabelText(
        'Current password',
      ),
    ).toHaveFocus();
  });

  it('REQ-725: a lapsed set-up says so and starts again, and a refused code is cleared', async () => {
    const user = userEvent.setup();
    let lapsed = false;
    const view = open(ACCOUNT, {
      'POST /account/totp': () =>
        json(201, lapsed ? { ...ENROLMENT, expires_at: '2020-01-01T00:00:00.000Z' } : ENROLMENT),
      'POST /account/totp/confirm': () => apiError(400, 'totp_code_invalid', 'That code is wrong'),
    });
    const begin = async (): Promise<void> => {
      const setup = within(await screen.findByRole('form', { name: 'Set up two-step' }));
      await user.type(setup.getByLabelText('Current password'), 'my-password-1');
      await user.click(setup.getByRole('button', { name: 'Set up two-step' }));
    };
    await begin();
    const code = await screen.findByLabelText('Code from the app');
    await user.type(code, '111111');
    await user.click(screen.getByRole('button', { name: 'Turn on two-step' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is wrong');
    expect(code).toHaveValue('');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    lapsed = true;
    await begin();
    await user.type(await screen.findByLabelText('Code from the app'), '222222');
    await user.click(screen.getByRole('button', { name: 'Turn on two-step' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This set-up has expired');
    expect(view.calls.filter((c) => c.path === '/account/totp/confirm')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Start again' }));
    expect(
      within(await screen.findByRole('form', { name: 'Set up two-step' })).getByLabelText(
        'Current password',
      ),
    ).toHaveFocus();
  });

  it('REQ-725: set-up already on in another tab re-reads the account', async () => {
    const user = userEvent.setup();
    let reads = 0;
    open(ACCOUNT, {
      'GET /account': () => {
        reads += 1;
        return json(200, ACCOUNT);
      },
      'POST /account/totp': () => apiError(409, 'totp_already_enabled', 'TOTP is already on'),
    });
    const setup = within(await screen.findByRole('form', { name: 'Set up two-step' }));
    await user.type(setup.getByLabelText('Current password'), 'my-password-1');
    await user.click(setup.getByRole('button', { name: 'Set up two-step' }));
    expect(await setup.findByRole('alert')).toHaveTextContent('TOTP is already on');
    await waitFor(() => {
      expect(reads).toBe(2);
    });
  });

  it('REQ-725: two-step that has to stay on offers no way to turn it off', async () => {
    open({ ...ACCOUNT, totp_enabled: true, totp_required: true });
    expect(await screen.findByText(/it has to stay on/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Turn off two-step' })).toBeNull();
  });

  it('REQ-725: a plain 403 gets no account link', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: { 'GET /runs': () => apiError(403, 'forbidden', 'Viewers cannot list runs') },
    });
    expect(await screen.findByText('Viewers cannot list runs')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open your account page' })).toBeNull();
  });

  it('REQ-725: a provider-only account is asked to set a password first', async () => {
    open({ ...ACCOUNT, has_password: false });
    expect(await screen.findByText(/set a password above first/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Set up two-step' })).toBeNull();
  });

  it('REQ-725: a page refused for a missing authenticator links to the account page', async () => {
    renderSignedIn({
      hash: '#/runs',
      routes: {
        'GET /runs': () =>
          apiError(
            403,
            'totp_enrolment_required',
            'Someone else is in an org you belong to, so turn on TOTP on your account page first.',
          ),
      },
    });
    expect(await screen.findByRole('link', { name: 'Open your account page' })).toHaveAttribute(
      'href',
      '#/settings/account',
    );
  });

  it('REQ-725: Admin refused for a missing authenticator links to the account page too', async () => {
    renderSignedIn({
      hash: '#/settings/admin',
      routes: {
        'GET /ops/flags': () =>
          apiError(403, 'totp_enrolment_required', 'Turn on TOTP on your account page first.'),
      },
    });
    expect(await screen.findByRole('link', { name: 'Open your account page' })).toHaveAttribute(
      'href',
      '#/settings/account',
    );
  });
});

const AUTH_OPTIONS = {
  tenancy: 'multi',
  local: true,
  oidc: false,
  providers: ['google', 'github'],
  signup: true,
  password_reset: true,
  captcha_site_key: null,
  terms_version: '2026-12-01',
};

function openLinks(
  account: Account = ACCOUNT,
  routes: Record<string, Responder> = {},
  hash = '#/settings/account',
) {
  return renderSignedIn({
    hash,
    routes: {
      'GET /account': () => json(200, account),
      'GET /auth/options': () => json(200, AUTH_OPTIONS),
      ...routes,
    },
  });
}

const methods = () => screen.findByRole('region', { name: 'Sign-in methods' });

describe('v3 linked sign-in providers on Account (REQ-722)', () => {
  it('REQ-722: a linked provider offers Unlink, an offered one Link through its start route', async () => {
    openLinks();
    const card = within(await methods());
    expect(await card.findByRole('link', { name: 'Link Google' })).toHaveAttribute(
      'href',
      '/auth/google/start?intent=link',
    );
    expect(card.getByText('GitHub: ops@users.example.com')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Unlink GitHub' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(card.getByText('Linking needs a sign-in from the last 10 minutes.')).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-722: Link Google shows a spinner and is no new sign-in for the org picker', async () => {
    const user = userEvent.setup();
    openLinks();
    const link = await within(await methods()).findByRole('link', { name: 'Link Google' });
    link.addEventListener('click', (event) => {
      event.preventDefault();
    });
    await user.click(link);
    expect(link).toHaveAttribute('aria-disabled', 'true');
    expect(markFreshSignIn).not.toHaveBeenCalled();
  });

  it('REQ-722: unlinking asks first, then re-reads the account and says other sessions ended', async () => {
    const user = userEvent.setup();
    let linked = true;
    const view = openLinks(ACCOUNT, {
      'GET /account': () => json(200, linked ? ACCOUNT : { ...ACCOUNT, identities: [] }),
      'DELETE /account/identities/github': () => {
        linked = false;
        return new Response(null, { status: 204 });
      },
    });
    await user.click(await within(await methods()).findByRole('button', { name: 'Unlink GitHub' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Unlink GitHub?' });
    expect(dialog).toHaveTextContent(/Every other session of this account is signed out/);
    await user.click(within(dialog).getByRole('button', { name: 'Unlink GitHub' }));
    expect(await screen.findByText(/GitHub is unlinked/)).toBeInTheDocument();
    expect(view.calls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(
      await within(await methods()).findByRole('link', { name: 'Link GitHub' }),
    ).toBeInTheDocument();
  });

  it('REQ-722: the only way left to sign in can’t be unlinked, and the api refusals say why', async () => {
    const user = userEvent.setup();
    const providerOnly = { ...ACCOUNT, has_password: false };
    openLinks(providerOnly);
    const unlink = await within(await methods()).findByRole('button', { name: 'Unlink GitHub' });
    expect(unlink).toHaveAttribute('aria-disabled', 'true');
    expect(unlink).toHaveAccessibleDescription(/The only way to sign in/);
    await user.click(unlink);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('REQ-722: a stale session’s 403 asks for a new sign-in; another 403 shows the api’s words', async () => {
    const user = userEvent.setup();
    let refusal = apiError(403, 'forbidden', 'Sign in again, then unlink within 10 minutes');
    openLinks(ACCOUNT, { 'DELETE /account/identities/github': () => refusal });
    const unlink = async () => {
      await user.click(
        await within(await methods()).findByRole('button', { name: 'Unlink GitHub' }),
      );
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', {
          name: 'Unlink GitHub',
        }),
      );
    };
    await unlink();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unlinking needs a sign-in from the last 10 minutes',
    );
    refusal = apiError(403, 'totp_enrolment_required', 'Turn on TOTP on your account page first.');
    await unlink();
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Turn on TOTP on your account page first.',
      );
    });
  });

  it('REQ-722: a 409 last_sign_in_method says it is the only way left', async () => {
    const user = userEvent.setup();
    openLinks(ACCOUNT, {
      'DELETE /account/identities/github': () =>
        apiError(409, 'last_sign_in_method', 'Add a password or link another provider'),
    });
    await user.click(await within(await methods()).findByRole('button', { name: 'Unlink GitHub' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Unlink GitHub' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This is the only way left to sign in.',
    );
  });

  it('REQ-722: a link that came back says how it went once, then leaves the address clean', async () => {
    openLinks(ACCOUNT, {}, '#/settings/account?linked=google');
    expect(await screen.findByText(/Google is linked/)).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/account');
    });
    expect(screen.getByText(/Google is linked/)).toBeInTheDocument();
  });

  it('REQ-722: a link refused for an old sign-in says to sign in again', async () => {
    openLinks(ACCOUNT, {}, '#/settings/account?error=reauth_required');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Linking needs a sign-in from the last 10 minutes',
    );
  });

  it('REQ-722: a link to an identity of another account says so', async () => {
    openLinks(ACCOUNT, {}, '#/settings/account?error=identity_taken');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /already linked to a different Relay account/,
    );
  });
});
