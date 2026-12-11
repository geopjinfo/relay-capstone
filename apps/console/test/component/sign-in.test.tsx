// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SessionView } from '@relay/contract';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createSessionStore } from '../../src/api/session-store.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { axeViolations } from '../support/axe.js';
import { apiError, fakeFetch, json, type Responder } from '../support/fake-api.js';
import { LANDING_ROUTES } from '../support/render.js';
import { markFreshSignIn } from '../../src/app/fresh-sign-in.js';
import { takePendingInvite } from '../../src/app/pending-invite.js';
import type * as FreshSignIn from '../../src/app/fresh-sign-in.js';
import { buttonClass } from '../../src/components/button.js';

// Watched, not replaced: the org picker test proves what the mark does (REQ-731).
vi.mock('../../src/app/fresh-sign-in.js', async (importOriginal) => {
  const real = await importOriginal<typeof FreshSignIn>();
  return { ...real, markFreshSignIn: vi.fn(real.markFreshSignIn) };
});

const SESSION: SessionView = {
  user: { id: 'usr_1', email: 'ops@example.com', display_name: 'Ops' },
  method: 'local',
  created_at: '2026-11-29T10:00:00.000Z',
  expires_at: '2026-11-29T22:00:00.000Z',
  idle_timeout_seconds: 1_800,
};
const INVITE_PREVIEW = {
  org_name: 'Acme',
  invited_by: 'Ada Lovelace',
  email: 'grace@acme.io',
  org_role: 'member',
  workspaces: [],
  expires_at: '2026-12-16T10:00:00.000Z',
};
const BOTH = { 'GET /auth/methods': () => json(200, { local: true, oidc: true }) };
const SIGNED_OUT = {
  ...BOTH,
  'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
};
const V3_OPTIONS = {
  tenancy: 'multi',
  local: true,
  oidc: false,
  providers: ['google', 'github'],
  signup: true,
  password_reset: true,
  captcha_site_key: null,
  terms_version: '2026-12-01',
};

/** The console as main.tsx builds it, with the session store wired to the client. */
function renderSignIn(routes: Record<string, Responder>, hash = '') {
  window.location.hash = hash;
  const tokens = createTokenStore(window.sessionStorage);
  const sessions = createSessionStore();
  const fake = fakeFetch({ 'GET /workflows': () => json(200, []), ...LANDING_ROUTES, ...routes });
  const client = createApiClient({ fetch: fake.fetch, tokens, onSessionEnded: sessions.ended });
  const queryClient = createQueryClient();
  const view = render(<App services={{ client, tokens, sessions }} queryClient={queryClient} />);
  return { calls: fake.calls, client, sessions, queryClient, unmount: view.unmount };
}

describe('console sign-in', () => {
  it('REQ-211: an api without sign-in routes keeps the v1 token prompt, after one probe', async () => {
    const { calls } = renderSignIn({});
    expect(screen.getByLabelText('API token')).toBeInTheDocument();
    await waitFor(() => {
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /auth/methods']);
    });
    expect(screen.getByLabelText('API token')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sign in to Relay' })).not.toBeInTheDocument();
  });

  it('REQ-211: a held token skips the probe, so token calls are exactly v1 ones', async () => {
    window.sessionStorage.setItem('relay.token', 't');
    const { calls } = renderSignIn(SIGNED_OUT);
    expect(await screen.findByRole('heading', { name: 'Workflows' })).toBeInTheDocument();
    expect(calls.some((c) => c.path.startsWith('/auth/'))).toBe(false);
  });

  it('REQ-252, REQ-211, REQ-084: signed out, the page offers SSO and the email form, with no axe violations', async () => {
    renderSignIn(SIGNED_OUT);
    expect(await screen.findByRole('heading', { name: 'Sign in to Relay' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in with SSO' })).toHaveAttribute(
      'href',
      '/auth/oidc/start',
    );
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password');
    const code = screen.getByLabelText('Authenticator code');
    expect(code).toHaveAttribute('autocomplete', 'one-time-code');
    expect(code).toHaveAttribute('inputmode', 'numeric');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-211: only the methods the api offers are shown', async () => {
    renderSignIn({
      'GET /auth/methods': () => json(200, { local: false, oidc: true }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
    });
    expect(await screen.findByRole('link', { name: 'Sign in with SSO' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in with SAML' })).not.toBeInTheDocument();
  });

  it('REQ-737: an api with SAML on offers Sign in with SAML, and none without it', async () => {
    renderSignIn({
      'GET /auth/methods': () => json(200, { local: false, oidc: false, saml: true }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
    });
    expect(await screen.findByRole('link', { name: 'Sign in with SAML' })).toHaveAttribute(
      'href',
      '/auth/saml/start',
    );
    expect(screen.queryByRole('link', { name: 'Sign in with SSO' })).not.toBeInTheDocument();
  });

  it('REQ-722: providers come before SSO and the email form', async () => {
    renderSignIn({
      'GET /auth/methods': () => json(200, { local: true, oidc: true, saml: true }),
      'GET /auth/options': () => json(200, V3_OPTIONS),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
    });
    const google = await screen.findByRole('link', { name: 'Continue with Google' });
    const github = screen.getByRole('link', { name: 'Continue with GitHub' });
    const sso = screen.getByRole('link', { name: 'Sign in with SSO' });
    const saml = screen.getByRole('link', { name: 'Sign in with SAML' });
    const email = screen.getByRole('form', { name: 'Sign in with email' });
    const before = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(google.compareDocumentPosition(github) & before).toBe(before);
    expect(github.compareDocumentPosition(sso) & before).toBe(before);
    expect(sso.compareDocumentPosition(saml) & before).toBe(before);
    expect(saml.compareDocumentPosition(email) & before).toBe(before);
  });

  it('REQ-722: sign-in uses the split auth preview frame', async () => {
    renderSignIn({
      'GET /auth/methods': () => json(200, { local: true, oidc: false }),
      'GET /auth/options': () => json(200, V3_OPTIONS),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
    });
    const heading = await screen.findByRole('heading', { name: 'Sign in to Relay' });
    expect(heading.closest('[data-auth-content]')).not.toBeNull();
    expect(document.querySelector('[data-auth-shell="sign-in"]')).not.toBeNull();
    const brand = screen.getByRole('link', { name: 'relay' });
    expect(brand).toHaveTextContent('relay');
    const art = document.querySelector('[data-auth-art][aria-hidden="true"]');
    expect(art).not.toBeNull();
    expect(art).toHaveTextContent('LIVE TRACE · RUN C21F09AA · REFUND $340.00');
    expect(art).toHaveTextContent('finished once · 0 duplicate charges');
  });

  it('REQ-722: SSO is a secondary option, not the primary button', async () => {
    renderSignIn({
      'GET /auth/methods': () => json(200, { local: true, oidc: true, saml: true }),
      'GET /auth/options': () => json(200, { ...V3_OPTIONS, providers: [] }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
    });
    const sso = await screen.findByRole('link', { name: 'Sign in with SSO' });
    const saml = screen.getByRole('link', { name: 'Sign in with SAML' });
    expect(sso).toHaveClass(...buttonClass('secondary').split(' '));
    expect(saml).toHaveClass(...buttonClass('secondary').split(' '));
    const primary = buttonClass('primary');
    const primaryElements = Array.from(document.querySelectorAll('a, button')).filter(
      (element) => element.className === primary,
    );
    expect(primaryElements).toEqual([screen.getByRole('button', { name: 'Sign in' })]);
  });

  it('REQ-722: the "or with email" line shows only when another way in sits above the form', async () => {
    renderSignIn({
      'GET /auth/methods': () => json(200, { local: true, oidc: false }),
      'GET /auth/options': () => json(200, { ...V3_OPTIONS, providers: [] }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
    });
    await screen.findByRole('form', { name: 'Sign in with email' });
    expect(screen.queryByText('or with email')).not.toBeInTheDocument();
  });

  it('REQ-723: the forgot-password link sits with the password field', async () => {
    renderSignIn({
      ...SIGNED_OUT,
      'GET /auth/options': () => json(200, V3_OPTIONS),
    });
    const forgot = await screen.findByRole('link', { name: 'Forgot your password?' });
    const passwordLabel = screen.getByText('Password');
    expect(passwordLabel.parentElement).toBe(forgot.parentElement);
    expect(forgot).toHaveAttribute('href', '#/reset');
  });

  it('REQ-211, REQ-217: the email form signs in with the CSRF header; a refusal shows the api message and clears the code', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { calls } = renderSignIn({
      ...SIGNED_OUT,
      'POST /auth/login': () => {
        attempts += 1;
        return attempts === 1
          ? apiError(401, 'unauthorized', 'Email, password or code is wrong')
          : json(200, SESSION, { 'cache-control': 'no-store' });
      },
    });
    await user.type(await screen.findByLabelText('Email'), ' ops@example.com ');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await user.type(screen.getByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Email, password or code is wrong')).toHaveAttribute(
      'role',
      'alert',
    );
    expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
    expect(markFreshSignIn).not.toHaveBeenCalled();
    const first = calls.find((c) => c.method === 'POST' && c.path === '/auth/login');
    expect(first?.headers.get('x-relay-csrf')).toBe('1');
    expect(first?.headers.get('authorization')).toBeNull();
    expect(JSON.parse(first?.body ?? '{}')).toEqual({
      email: 'ops@example.com',
      password: 'correct horse battery staple',
      code: '123456',
    });
    await user.type(screen.getByLabelText('Authenticator code'), '654321');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    // A password sign-in marks the tab in memory only (REQ-731).
    expect(markFreshSignIn).toHaveBeenCalledWith();
    // The user menu loads after the first paint (D-872); until then the name is a plain span.
    expect(await screen.findByRole('button', { name: 'Ops' })).toBeInTheDocument();
    // Nothing about the session is kept in the page's storage: it lives in the HttpOnly cookie.
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);
  });

  it('REQ-652: the demo account is named on the page and signs in without the code field', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignIn({
      'GET /auth/methods': () =>
        json(200, { local: true, oidc: false, demo_account: { email: 'grader@example.com' } }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
      'POST /auth/login': () =>
        json(200, { ...SESSION, user: { ...SESSION.user, email: 'grader@example.com' } }),
    });
    expect(await screen.findByText('grader@example.com')).toBeInTheDocument();
    expect(screen.getByLabelText('Authenticator code')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Email'), 'Grader@Example.com');
    expect(screen.queryByLabelText('Authenticator code')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    const sent = calls.find((c) => c.method === 'POST' && c.path === '/auth/login');
    expect(JSON.parse(sent?.body ?? '{}')).toEqual({
      email: 'Grader@Example.com',
      password: 'correct horse battery staple',
    });
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it("REQ-211: a provider's error on the sign-in route is shown in words", async () => {
    renderSignIn(SIGNED_OUT, '#/sign-in?error=no_account');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That account has no access to Relay. Ask an administrator to add you.',
    );
  });

  it('REQ-276: an SSO sign-in refused for a missing second factor says how to fix it', async () => {
    renderSignIn(SIGNED_OUT, '#/sign-in?error=mfa_required');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your provider signed you in with one factor. Turn on two-step sign-in there, then start again.',
    );
  });

  it('REQ-436: an OIDC enrolment refusal tells admins how to regain access', async () => {
    renderSignIn(SIGNED_OUT, '#/sign-in?error=totp_enrolment_required');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Admins and owners must enrol a Relay authenticator. Contact your operator to set up TOTP, then sign in again.',
    );
  });

  it('REQ-436: an OIDC enrolment refusal stays visible with an old session cookie', async () => {
    renderSignIn(
      { ...BOTH, 'GET /auth/session': () => json(200, SESSION) },
      '#/sign-in?error=totp_enrolment_required',
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Admins and owners must enrol a Relay authenticator. Contact your operator to set up TOTP, then sign in again.',
    );
    expect(window.location.hash).toBe('#/sign-in?error=totp_enrolment_required');
  });

  it('REQ-722: Google and GitHub refusals say what to do next', async () => {
    const lines = {
      link_required: /Sign in with your password, then link the provider under Account/,
      identity_taken: /belongs to a different Relay account/,
      reauth_required: /Sign in again, then link it under Account within 10 minutes/,
    };
    for (const [code, line] of Object.entries(lines)) {
      const view = renderSignIn(SIGNED_OUT, `#/sign-in?error=${code}`);
      expect(await screen.findByRole('alert')).toHaveTextContent(line);
      view.unmount();
    }
  });

  it('REQ-731: SSO marks the tab across the provider round trip', async () => {
    const user = userEvent.setup();
    vi.mocked(markFreshSignIn).mockClear();
    renderSignIn(SIGNED_OUT);
    const sso = await screen.findByRole('link', { name: 'Sign in with SSO' });
    sso.addEventListener('click', (event) => {
      event.preventDefault();
    });
    await user.click(sso);
    expect(markFreshSignIn).toHaveBeenCalledWith(true);
    expect(window.sessionStorage.getItem('relay.fresh-sign-in')).toBe('1');
    window.sessionStorage.clear();
  });

  it('REQ-732: signing in from an invite opens the invite again, not the home page', async () => {
    const user = userEvent.setup();
    const invite = `rly_inv_${'i'.repeat(43)}`;
    const { calls } = renderSignIn(
      {
        ...SIGNED_OUT,
        [`GET /invites/${invite}`]: () => json(200, INVITE_PREVIEW),
        'POST /auth/login': () => json(200, SESSION, { 'cache-control': 'no-store' }),
        [`POST /invites/${invite}/accept`]: () => new Response(null, { status: 204 }),
      },
      `#/invite/${invite}`,
    );
    await screen.findByRole('heading', { name: 'Join Acme on Relay' });
    await user.click(screen.getByRole('link', { name: 'Sign in' }));
    expect(await screen.findByText(/Your invite opens once you.re signed in/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Email'), 'grace@acme.io');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await user.type(screen.getByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('heading', { name: 'You joined Acme' })).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST' && c.path === `/invites/${invite}/accept`)).toBe(
      true,
    );
    // Only once: a later sign-in in the same page goes home as before.
    expect(window.sessionStorage.length).toBe(0);
  });

  it('REQ-722, REQ-732: a refused provider sign-in keeps the invite for the next try, out of the address', async () => {
    const invite = `rly_inv_${'j'.repeat(43)}`;
    renderSignIn(
      {
        ...SIGNED_OUT,
        'GET /auth/options': () =>
          json(200, {
            tenancy: 'multi',
            local: true,
            oidc: false,
            providers: ['google'],
            signup: true,
            password_reset: true,
            captcha_site_key: null,
            terms_version: '2026-12-01',
          }),
      },
      `#/sign-in?error=link_required&invite=${invite}`,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(/Sign in with your password/);
    expect(await screen.findByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      `/auth/google/start?invite=${invite}`,
    );
    expect(window.location.hash).toBe('#/sign-in?error=link_required');
    takePendingInvite();
  });

  it('REQ-211: an unknown error code shows a generic line, never the code itself', async () => {
    renderSignIn(SIGNED_OUT, '#/sign-in?error=%3Cscript%3E');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Signing in didn't finish. Start again.",
    );
    expect(document.body.textContent).not.toContain('script');
  });

  it('REQ-211: a live session cookie opens the console; sign out posts logout with the header and returns to sign-in', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignIn({
      ...BOTH,
      'GET /auth/session': () => json(200, SESSION),
      'POST /auth/logout': () => new Response(null, { status: 204 }),
    });
    await user.click(await screen.findByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to Relay' })).toBeInTheDocument();
    const out = calls.find((c) => c.method === 'POST' && c.path === '/auth/logout');
    expect(out?.headers.get('x-relay-csrf')).toBe('1');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-211: a 401 on a data call ends the session: back to sign-in, the cache emptied', async () => {
    const { client, queryClient } = renderSignIn(
      {
        ...BOTH,
        'GET /auth/session': () => json(200, SESSION),
        'GET /runs': () => apiError(401, 'unauthorized', 'Missing or invalid token'),
      },
      '#/workflows',
    );
    expect(await screen.findByRole('button', { name: 'Ops' })).toBeInTheDocument();
    queryClient.setQueryData(['secret'], 1);
    await expect(client.request('/runs')).rejects.toThrow();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session ended. Sign in again.',
    );
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
  });

  it('REQ-211: "Use an API token instead" opens the token prompt', async () => {
    const user = userEvent.setup();
    renderSignIn(SIGNED_OUT);
    await user.click(await screen.findByRole('button', { name: 'Use an API token instead' }));
    expect(screen.getByLabelText('API token')).toBeInTheDocument();
  });
  it('REQ-211: a probe that fails any other way keeps the token prompt', async () => {
    for (const routes of [
      { 'GET /auth/methods': () => Promise.reject(new TypeError('fetch failed')) },
      { ...BOTH, 'GET /auth/session': () => apiError(500, 'internal_error', 'Internal error') },
    ]) {
      const { calls, unmount } = renderSignIn(routes);
      await waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.getByLabelText('API token')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Sign in to Relay' })).not.toBeInTheDocument();
      unmount();
    }
  });

  it('REQ-211: the probe sends no token, so a token typed meanwhile is never cleared by its 401', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { calls } = renderSignIn({
      ...BOTH,
      'GET /auth/session': async () => {
        await gate;
        return apiError(401, 'unauthorized', 'No active session');
      },
    });
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/auth/session')).toBe(true);
    });
    await user.type(screen.getByLabelText('API token'), 'good-token');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    release();
    expect(await screen.findByRole('heading', { name: 'Workflows' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem('relay.token')).toBe('good-token');
    for (const c of calls.filter((c) => c.path.startsWith('/auth/'))) {
      expect(c.headers.get('authorization')).toBeNull();
    }
  });

  it('REQ-211: a 401 from an /auth route does not end a cookie session', async () => {
    const { client } = renderSignIn({
      ...BOTH,
      'GET /auth/session': () => json(200, SESSION),
      'POST /auth/login': () => apiError(401, 'unauthorized', 'Email, password or code is wrong'),
    });
    expect(await screen.findByRole('button', { name: 'Ops' })).toBeInTheDocument();
    await expect(client.request('/auth/login', { method: 'POST', body: {} })).rejects.toThrow();
    expect(screen.getByRole('button', { name: 'Ops' })).toBeInTheDocument();
  });

  it('REQ-211: a failed logout stays signed in and says so; a good one empties the cache', async () => {
    const user = userEvent.setup();
    let fail = true;
    const { queryClient } = renderSignIn(
      {
        ...BOTH,
        'GET /auth/session': () => json(200, SESSION),
        'POST /auth/logout': () =>
          fail
            ? apiError(503, 'database_unavailable', 'The database is unavailable')
            : new Response(null, { status: 204 }),
      },
      '#/workflows',
    );
    await user.click(await screen.findByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't sign out. Try again.");
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    fail = false;
    queryClient.setQueryData(['secret'], 1);
    await user.click(screen.getByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to Relay' })).toBeInTheDocument();
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
  });

  it('REQ-211, REQ-248: signing in from #/sign-in moves to the overview', async () => {
    const user = userEvent.setup();
    renderSignIn(
      { ...SIGNED_OUT, 'POST /auth/login': () => json(200, SESSION) },
      '#/sign-in?error=sso_failed',
    );
    await user.type(await screen.findByLabelText('Email'), 'ops@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await user.type(screen.getByLabelText('Authenticator code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe('#/');
    });
  });
});
