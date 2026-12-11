// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { InvitePreview, SignInOptions } from '@relay/contract';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearFreshSignIn } from '../../src/app/fresh-sign-in.js';
import { takePendingInvite } from '../../src/app/pending-invite.js';
import { RESEND_COOLDOWN_S } from '../../src/routes/access/verify-page.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { renderConsole } from '../support/render.js';
import { createSessionStore } from '../../src/api/session-store.js';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { fakeFetch } from '../support/fake-api.js';
import { render } from '@testing-library/react';

// Only the sign-up nudge reaches motion here; the stub records it without running anything.
const miniAnimate = vi.hoisted(() =>
  vi.fn<(el: Element, frames: unknown, timing: unknown) => unknown>(() => ({
    stop: () => undefined,
    then: (done: () => void) => {
      done();
    },
  })),
);
vi.mock('motion/mini', () => ({ animate: miniAnimate }));

afterEach(() => {
  miniAnimate.mockClear();
  clearFreshSignIn();
  takePendingInvite();
});

const TOKEN = 'T'.repeat(43);
const INVITE = `rly_inv_${'i'.repeat(43)}`;
const OPTIONS: SignInOptions = {
  tenancy: 'multi',
  local: true,
  oidc: false,
  providers: ['google', 'github'],
  signup: true,
  password_reset: true,
  captcha_site_key: null,
  terms_version: '2026-12-01',
};
const PREVIEW: InvitePreview = {
  org_name: 'Acme',
  invited_by: 'Ada Lovelace',
  email: 'grace@acme.io',
  org_role: 'member',
  workspaces: [{ name: 'Production', role: 'editor' }],
  expires_at: '2026-12-16T10:00:00.000Z',
};

/** Lets the last test's hashchange fire first, so it can't re-route this test's page. */
async function open(hash: string, routes: Record<string, Responder>) {
  window.location.hash = hash;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return renderConsole({ hash, token: null, routes });
}

const body = (call: { body: string | null } | undefined): unknown =>
  JSON.parse(call?.body ?? 'null');

describe('v3 sign-up (REQ-720)', () => {
  it('REQ-720: sign-up uses the split auth preview frame', async () => {
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    const heading = await screen.findByRole('heading', { name: 'Create your Relay account' });
    expect(heading.closest('[data-auth-content]')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'relay' })).toHaveTextContent('relay');
    const art = document.querySelector('[data-auth-art][aria-hidden="true"]');
    expect(art).not.toBeNull();
    expect(art).toHaveTextContent('LIVE TRACE · RUN C21F09AA · REFUND $340.00');
    expect(art).toHaveTextContent('Your first run · about 3 minutes');
  });

  it('REQ-720: signs up with email and password, sends the terms version and shows check your inbox', async () => {
    const user = userEvent.setup();
    const view = await open('#/signup', {
      'GET /auth/options': () => json(200, OPTIONS),
      'POST /signup': () => json(202, { status: 'verification_sent' }),
    });
    await screen.findByRole('heading', { name: 'Create your Relay account' });
    expect(screen.getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      '/auth/github/start?intent=signup&terms=2026-12-01',
    );
    await user.type(screen.getByLabelText('Your name'), 'Ada');
    await user.type(screen.getByLabelText('Work email'), ' Ada@Example.com ');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await screen.findByRole('heading', { name: 'Check your inbox' });
    const post = view.calls.find((c) => c.method === 'POST');
    expect(body(post)).toEqual({
      email: 'ada@example.com',
      password: 'correct horse battery',
      display_name: 'Ada',
      accept_terms_version: '2026-12-01',
    });
    expect(post?.headers.get('authorization')).toBeNull();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-720: a short password or unticked terms is caught before anything is sent', async () => {
    const user = userEvent.setup();
    const view = await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    await user.type(await screen.findByLabelText('Your name'), 'Ada');
    await user.type(screen.getByLabelText('Work email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    const password = screen.getByLabelText('Password');
    expect(password).toHaveFocus();
    expect(password).toHaveAttribute('aria-invalid', 'true');
    expect(password).toHaveAccessibleDescription(/at least 12 characters/);
    await user.type(password, ' but longer now');
    // Live once a submit was tried: the field clears as soon as it is fixed.
    expect(password).not.toHaveAttribute('aria-invalid');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    const terms = screen.getByRole('checkbox');
    expect(terms).toHaveFocus();
    expect(terms).toHaveAccessibleDescription('Accept the terms to create an account.');
    expect(view.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('REQ-720, REQ-722: a refused provider sign-up says why on the sign-up page', async () => {
    await open('#/signup?error=signup_refused', {
      'GET /auth/options': () => json(200, OPTIONS),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent("couldn't create an account");
    expect(screen.getByText(/Continuing with a provider accepts the/)).toBeInTheDocument();
  });

  it('REQ-722, REQ-727: an existing address and changed terms each get their own line', async () => {
    await open('#/signup?error=link_required', {
      'GET /auth/options': () => json(200, OPTIONS),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('reset your password');
    await open('#/signup?error=terms_outdated', {
      'GET /auth/options': () => json(200, OPTIONS),
    });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('The terms changed');
    });
  });

  it('REQ-722: from an invite the provider buttons carry the terms version and the invite', async () => {
    await open(`#/signup?invite=${INVITE}`, {
      'GET /auth/options': () => json(200, OPTIONS),
    });
    const link = await screen.findByRole('link', { name: 'Continue with Google' });
    expect(link).toHaveAttribute(
      'href',
      `/auth/google/start?intent=signup&terms=2026-12-01&invite=${INVITE}`,
    );
  });

  it('REQ-720: errors wait for the first submit, then sit under each field until fixed', async () => {
    const user = userEvent.setup();
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    const email = await screen.findByLabelText('Work email');
    await user.type(email, 'ada@');
    expect(email).not.toHaveAttribute('aria-invalid');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    // The first field in the form that is wrong takes focus; every wrong one says why.
    expect(screen.getByLabelText('Your name')).toHaveFocus();
    expect(screen.getByLabelText('Your name')).toHaveAccessibleDescription('Enter your name.');
    expect(email).toHaveAccessibleDescription(/Enter a valid email address/);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.type(email, 'example.com');
    expect(email).not.toHaveAttribute('aria-invalid');
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-720: the strength meter grades the password and says it in words', async () => {
    const user = userEvent.setup();
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    const password = await screen.findByLabelText('Password');
    expect(screen.queryByText(/^Strength:/)).not.toBeInTheDocument();
    await user.type(password, 'short');
    expect(password).toHaveAccessibleDescription(/Strength: Too short/);
    await user.clear(password);
    await user.type(password, 'twelve chars');
    expect(password).toHaveAccessibleDescription(/Strength: Weak/);
    await user.type(password, ' plus more words, 42');
    expect(password).toHaveAccessibleDescription(/Strength: Strong/);
  });

  it('REQ-720, REQ-348: the first wrong field nudges once, and under Reduced only takes focus', async () => {
    const user = userEvent.setup();
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    const create = await screen.findByRole('button', { name: 'Create account' });
    try {
      document.documentElement.dataset.motion = 'full';
      await user.click(create);
      expect(miniAnimate).toHaveBeenCalledTimes(1);
      expect(miniAnimate.mock.calls[0]?.[0]).toBe(screen.getByLabelText('Your name'));
      miniAnimate.mockClear();
      document.documentElement.dataset.motion = 'reduced';
      await user.click(create);
      expect(screen.getByLabelText('Your name')).toHaveFocus();
      expect(miniAnimate).not.toHaveBeenCalled();
      // The meter's segments drop their colour easing under the same setting.
      await user.type(screen.getByLabelText('Password'), 'a long enough phrase');
      const segment = document.querySelector('[data-level] > span');
      expect(segment?.className).toContain('motion-cut:transition-none');
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });

  it('REQ-720: a missed terms box nudges its row, not the tiny box', async () => {
    const user = userEvent.setup();
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    await user.type(await screen.findByLabelText('Your name'), 'Ada');
    await user.type(screen.getByLabelText('Work email'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'a long enough phrase');
    document.documentElement.dataset.motion = 'full';
    try {
      await user.click(screen.getByRole('button', { name: 'Create account' }));
      const box = screen.getByRole('checkbox');
      expect(box).toHaveFocus();
      expect(miniAnimate).toHaveBeenCalledTimes(1);
      expect(miniAnimate.mock.calls[0]?.[0]).toBe(box.closest('label'));
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });

  it('REQ-720, REQ-348: with no in-app setting, the system reduce setting decides', async () => {
    const user = userEvent.setup();
    let reduce = false;
    window.matchMedia = vi.fn((query: string) => ({
      matches: reduce && query.includes('reduce'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
      const create = await screen.findByRole('button', { name: 'Create account' });
      await user.click(create);
      expect(miniAnimate).toHaveBeenCalledTimes(1);
      miniAnimate.mockClear();
      reduce = true;
      await user.click(create);
      expect(screen.getByLabelText('Your name')).toHaveFocus();
      expect(miniAnimate).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'matchMedia');
    }
  });

  it('REQ-720: a provider button shows a spinner once pressed and ignores a second press', async () => {
    const user = userEvent.setup();
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    const google = await screen.findByRole('link', { name: 'Continue with Google' });
    // jsdom can't leave the page; the handler's own work is what is checked.
    google.addEventListener('click', (event) => {
      if (!event.defaultPrevented) event.preventDefault();
    });
    const slot = google.querySelector('span');
    expect(slot?.className).toContain('size-3.5');
    await user.click(google);
    expect(google).toHaveAttribute('aria-disabled', 'true');
    // The spinner fills a slot that was there before, so the width doesn't change.
    expect(google.querySelector('span')).toBe(slot);
    expect(slot?.querySelector('svg')).not.toBeNull();
    expect(google).toHaveAccessibleName('Continue with Google');
    expect(screen.getByText('Opening Google...')).toHaveAttribute('role', 'status');
    expect(window.sessionStorage.getItem('relay.fresh-sign-in')).toBe('1');
    // Back from the provider through the back-forward cache, the button works again.
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await waitFor(() => {
      expect(google).not.toHaveAttribute('aria-disabled', 'true');
    });
  });

  it('REQ-720: a press that opens a new tab leaves this one as it was', async () => {
    const user = userEvent.setup();
    await open('#/signup', { 'GET /auth/options': () => json(200, OPTIONS) });
    const github = await screen.findByRole('link', { name: 'Continue with GitHub' });
    github.addEventListener('click', (event) => {
      event.preventDefault();
    });
    await user.keyboard('{Control>}');
    await user.click(github);
    await user.keyboard('{/Control}');
    expect(github).not.toHaveAttribute('aria-disabled', 'true');
    expect(github.querySelector('svg')).toBeNull();
    expect(window.sessionStorage.getItem('relay.fresh-sign-in')).toBeNull();
  });

  it('REQ-720: with no v3 routes, or sign-up closed, the page says to ask for an invite', async () => {
    await open('#/signup', {});
    await screen.findByRole('heading', { name: "Sign-up isn't open here" });
  });

  it('REQ-732: an invite link opens sign-up on an invite-only install and carries its token', async () => {
    const user = userEvent.setup();
    const view = await open(`#/signup?invite=${INVITE}`, {
      'GET /auth/options': () => json(200, { ...OPTIONS, signup: false }),
      'POST /signup': () => json(202, { status: 'verification_sent' }),
    });
    await screen.findByText(/no new organization is made/);
    expect(screen.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      `/auth/google/start?intent=signup&terms=2026-12-01&invite=${INVITE}`,
    );
    await user.type(screen.getByLabelText('Your name'), 'Grace');
    await user.type(screen.getByLabelText('Work email'), 'grace@acme.io');
    await user.type(screen.getByLabelText('Password'), 'a long enough phrase');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await screen.findByRole('heading', { name: 'Check your inbox' });
    expect(body(view.calls.find((c) => c.method === 'POST'))).toMatchObject({
      invite_token: INVITE,
    });
    expect(window.location.href).not.toContain(INVITE);
  });

  it('REQ-732: a password sign-up from an invite says to open the link again after verifying', async () => {
    const user = userEvent.setup();
    await open(`#/signup?invite=${INVITE}`, {
      'GET /auth/options': () => json(200, OPTIONS),
      'POST /signup': () => json(202, { status: 'verification_sent' }),
    });
    await user.type(await screen.findByLabelText('Your name'), 'Grace');
    await user.type(screen.getByLabelText('Work email'), 'grace@acme.io');
    await user.type(screen.getByLabelText('Password'), 'a long enough phrase');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await screen.findByRole('heading', { name: 'Check your inbox' });
    expect(
      screen.getByText('After verifying, open the invite link from your email again to join.'),
    ).toBeInTheDocument();
  });
});

describe('v3 provider sign-up (REQ-722)', () => {
  it('REQ-722: a provider sign-up carries the invite, and a refusal coming back is said in words', async () => {
    await open(`#/signup?invite=${INVITE}&error=identity_taken`, {
      'GET /auth/options': () => json(200, OPTIONS),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /belongs to a different Relay account/,
    );
    expect(screen.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      `/auth/google/start?intent=signup&terms=2026-12-01&invite=${INVITE}`,
    );
    // Both are read once; the address keeps neither.
    expect(window.location.href).not.toContain(INVITE);
    expect(window.location.href).not.toContain('identity_taken');
  });
});

describe('v3 email verification (REQ-721)', () => {
  it('REQ-721: verification uses the split auth preview frame', async () => {
    await open('#/verify?email=ada%40example.com', {});
    const heading = await screen.findByRole('heading', { name: 'Check your inbox' });
    expect(heading.closest('[data-auth-content]')).not.toBeNull();
    expect(document.querySelector('[data-auth-art][aria-hidden="true"]')).not.toBeNull();
  });

  it('REQ-721: the emailed link spends its token once and drops it from the address bar', async () => {
    const view = await open(`#/verify?token=${TOKEN}`, {
      'POST /signup/verify': () => new Response(null, { status: 204 }),
    });
    await screen.findByRole('heading', { name: 'Email confirmed' });
    expect(window.location.hash).toBe('#/verify');
    const posts = view.calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(body(posts[0])).toEqual({ token: TOKEN });
  });

  it('REQ-721: StrictMode mounting twice still spends the link with one POST', async () => {
    window.location.hash = `#/verify?token=${TOKEN}`;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const tokens = createTokenStore(window.sessionStorage);
    const sessions = createSessionStore();
    const fake = fakeFetch({
      'GET /auth/methods': () => json(200, { local: true, oidc: false }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
      'POST /signup/verify': () => new Response(null, { status: 204 }),
    });
    const client = createApiClient({ fetch: fake.fetch, tokens, onSessionEnded: sessions.ended });
    render(
      <StrictMode>
        <App services={{ client, tokens, sessions }} queryClient={createQueryClient()} />
      </StrictMode>,
    );
    await screen.findByRole('heading', { name: 'Email confirmed' });
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('REQ-723: a finished step moves focus to its heading, a failure to its line', async () => {
    const user = userEvent.setup();
    let answer: Responder = () => new Response('Bad gateway', { status: 502 });
    await open('#/reset', { 'POST /auth/reset': (call) => answer(call) });
    await user.type(await screen.findByLabelText('Email'), 'ada@example.com');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    const failure = await screen.findByRole('alert');
    // A proxy's 502 is not the user's connection.
    expect(failure).toHaveTextContent('HTTP 502');
    expect(failure).toHaveFocus();
    answer = () => json(202, null);
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByRole('heading', { name: 'Check your inbox' })).toHaveFocus();
  });

  it('REQ-721: an expired link says so in one line', async () => {
    await open(`#/verify?token=${TOKEN}`, {
      'POST /signup/verify': () => apiError(400, 'token_expired', 'expired'),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('That link has expired.');
  });

  it('REQ-721: resend waits out a cooldown before it can send again', async () => {
    const user = userEvent.setup();
    const view = await open('#/verify?email=ada%40example.com', {
      'POST /signup/resend': () => json(202, null),
    });
    await user.click(await screen.findByRole('button', { name: 'Send the link again' }));
    const button = await screen.findByRole('button', {
      name: `Send again in ${String(RESEND_COOLDOWN_S)} s`,
    });
    await user.click(button);
    await screen.findByText(/Sent\./);
    expect(view.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(body(view.calls[0])).toEqual({ email: 'ada@example.com' });
  });
});

describe('v3 password reset (REQ-723)', () => {
  it('REQ-723: reset keeps its step strip inside the split auth preview frame', async () => {
    await open('#/reset', {});
    const heading = await screen.findByRole('heading', { name: 'Reset your password' });
    expect(heading.closest('[data-auth-content]')).not.toBeNull();
    expect(screen.getByLabelText('Reset progress')).toBeInTheDocument();
    expect(document.querySelector('[data-auth-art][aria-hidden="true"]')).not.toBeNull();
  });

  it('REQ-723: asking for a link answers the same whether or not the account exists', async () => {
    const user = userEvent.setup();
    const view = await open('#/reset', { 'POST /auth/reset': () => json(202, null) });
    await user.type(await screen.findByLabelText('Email'), 'nobody@example.com');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'If nobody@example.com has a Relay account',
    );
    expect(view.calls).toHaveLength(1);
  });

  it('REQ-723: reset shows a three-step progress with the current step marked', async () => {
    const user = userEvent.setup();
    const view = await open('#/reset', { 'POST /auth/reset': () => json(202, null) });
    expect(await screen.findByLabelText('Reset progress')).toHaveTextContent('Step 1 of 3: Email');
    expect(screen.getByText('Step 1 of 3: Email').parentElement).toHaveAttribute(
      'aria-current',
      'step',
    );
    await user.type(screen.getByLabelText('Email'), 'ada@example.com');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByLabelText('Reset progress')).toHaveTextContent(
      'Step 2 of 3: Check your inbox',
    );
    expect(screen.getByText('Step 2 of 3: Check your inbox').parentElement).toHaveAttribute(
      'aria-current',
      'step',
    );
    view.unmount();
    await open(`#/reset?token=${TOKEN}`, {});
    expect(await screen.findByLabelText('Reset progress')).toHaveTextContent(
      'Step 3 of 3: New password',
    );
    expect(screen.getByText('Step 3 of 3: New password').parentElement).toHaveAttribute(
      'aria-current',
      'step',
    );
  });

  it('REQ-723: a mismatched repeat is shown under the second field', async () => {
    const user = userEvent.setup();
    await open(`#/reset?token=${TOKEN}`, {});
    await user.type(await screen.findByLabelText('New password'), 'a brand new phrase');
    await user.type(screen.getByLabelText('Repeat the new password'), 'a brand new phrasE');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    const repeat = screen.getByLabelText('Repeat the new password');
    expect(repeat).toHaveFocus();
    expect(repeat).toHaveAccessibleDescription("The two passwords don't match.");
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('REQ-723: a new password must match and be long enough, then signs out everywhere', async () => {
    const user = userEvent.setup();
    const view = await open(`#/reset?token=${TOKEN}`, {
      'POST /auth/reset/confirm': () => new Response(null, { status: 204 }),
    });
    await screen.findByRole('heading', { name: 'Choose a new password' });
    expect(window.location.hash).toBe('#/reset');
    await user.type(screen.getByLabelText('New password'), 'a brand new phrase');
    await user.type(screen.getByLabelText('Repeat the new password'), 'a brand new phrasE');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(screen.getByLabelText('Repeat the new password')).toHaveAccessibleDescription(
      "The two passwords don't match.",
    );
    await user.clear(screen.getByLabelText('Repeat the new password'));
    await user.type(screen.getByLabelText('Repeat the new password'), 'a brand new phrase');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByRole('status')).toHaveTextContent('signed out everywhere');
    expect(body(view.calls.find((c) => c.method === 'POST'))).toEqual({
      token: TOKEN,
      password: 'a brand new phrase',
    });
  });
});

describe('v3 accept invite (REQ-732)', () => {
  const path = `/invites/${INVITE}`;

  it('REQ-732: invite uses the split auth preview frame', async () => {
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
    });
    const heading = await screen.findByRole('heading', { name: 'Join Acme on Relay' });
    expect(heading.closest('[data-auth-content]')).not.toBeNull();
    expect(document.querySelector('[data-auth-art][aria-hidden="true"]')).not.toBeNull();
  });

  it('REQ-732: an invite opens provider sign-up on an invite-only install', async () => {
    const user = userEvent.setup();
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      'GET /auth/options': () => json(200, { ...OPTIONS, signup: false }),
    });
    await user.click(await screen.findByRole('link', { name: 'Create an account to join' }));
    expect(await screen.findByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      `/auth/google/start?intent=signup&terms=2026-12-01&invite=${INVITE}`,
    );
    expect(screen.getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      `/auth/github/start?intent=signup&terms=2026-12-01&invite=${INVITE}`,
    );
  });

  it('REQ-732: shows the org, inviter and roles, and joins on accept', async () => {
    const user = userEvent.setup();
    const view = await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      [`POST ${path}/accept`]: () => new Response(null, { status: 204 }),
    });
    await screen.findByRole('heading', { name: 'Join Acme on Relay' });
    // A signed-in tab's org list is stale once the invite is accepted.
    view.queryClient.setQueryData(['me', 'orgs'], { orgs: [] });
    // The live token is dropped from the address bar and history as soon as the page reads it.
    expect(window.location.hash).toBe('#/invite');
    expect(screen.getByText(/Ada Lovelace invited grace@acme.io as member/)).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Production' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('heading', { name: 'You joined Acme' })).toHaveFocus();
    expect(view.queryClient.getQueryState(['me', 'orgs'])?.isInvalidated).toBe(true);
    expect(view.calls.map((c) => `${c.method} ${c.path}`)).toContain(`POST ${path}/accept`);
  });

  it('REQ-732: accepting while signed out asks to sign in first', async () => {
    const user = userEvent.setup();
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      [`POST ${path}/accept`]: () => apiError(401, 'unauthorized', 'No session'),
    });
    await user.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in as grace@acme.io first');
    // Held for after sign-in, so the person needn't find the email again (D-2127).
    expect(takePendingInvite()).toBe(INVITE);
  });

  it('REQ-732: only already_member reads as already a member; another conflict is said in words', async () => {
    const user = userEvent.setup();
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      [`POST ${path}/accept`]: () => apiError(409, 'conflict', 'This invite was already used'),
    });
    await user.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This invite was already used');
    expect(screen.queryByText(/already in/i)).not.toBeInTheDocument();
  });

  it('REQ-732: accepting before verifying says to verify first', async () => {
    const user = userEvent.setup();
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      [`POST ${path}/accept`]: () =>
        apiError(403, 'email_unverified', 'Verify your email before accepting'),
    });
    await user.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Verify grace@acme.io first. The link is in the email Relay sent when the account was made.',
    );
    expect(screen.getByRole('link', { name: 'Send it again' })).toHaveAttribute(
      'href',
      '#/verify?email=grace%40acme.io',
    );
  });

  it('REQ-732: accepting as another address names the invited one', async () => {
    const user = userEvent.setup();
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      [`POST ${path}/accept`]: () => apiError(403, 'forbidden', 'Wrong address'),
    });
    await user.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This invite went to grace@acme.io. Sign in as that address to accept it.',
    );
    await user.click(screen.getByRole('link', { name: 'Sign in' }));
    expect(takePendingInvite()).toBe(INVITE);
  });

  it('REQ-732: accepting when already a member says so', async () => {
    const user = userEvent.setup();
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      [`POST ${path}/accept`]: () => apiError(409, 'already_member', 'Already a member'),
    });
    await user.click(await screen.findByRole('button', { name: 'Accept invite' }));
    expect(await screen.findByRole('heading', { name: "You're already in Acme" })).toHaveFocus();
    expect(screen.getByRole('link', { name: 'Open Relay' })).toHaveAttribute('href', '#/');
  });

  it('REQ-732: the invite says in words what each workspace role can do', async () => {
    await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () =>
        json(200, {
          ...PREVIEW,
          workspaces: [
            { name: 'View', role: 'viewer' },
            { name: 'Approve', role: 'approver' },
            { name: 'Edit', role: 'editor' },
            { name: 'Admin', role: 'admin' },
            { name: 'Own', role: 'owner' },
          ],
        }),
    });
    await screen.findByRole('heading', { name: 'Join Acme on Relay' });
    expect(
      screen.getByRole('cell', { name: 'Viewer: sees workflows and runs' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Approver: decides approvals' })).toBeInTheDocument();
    expect(
      screen.getByRole('cell', { name: 'Editor: builds and runs workflows' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('cell', { name: 'Admin: manages the workspace and its members' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('cell', { name: 'Owner: everything, including deleting the workspace' }),
    ).toBeInTheDocument();
  });

  it('REQ-732: a new person signs up from the invite, and a dead invite says why', async () => {
    const user = userEvent.setup();
    const view = await open(`#/invite/${INVITE}`, {
      [`GET ${path}`]: () => json(200, PREVIEW),
      'GET /auth/options': () => json(200, { ...OPTIONS, signup: false, providers: [] }),
      'POST /signup': () => json(202, { status: 'verification_sent' }),
    });
    const join = await screen.findByRole('link', { name: 'Create an account to join' });
    expect(join).toHaveAttribute('href', '#/signup');
    await user.click(join);
    await screen.findByText(/no new organization is made/);
    expect(window.location.href).not.toContain(INVITE);
    await user.type(screen.getByLabelText('Your name'), 'Grace');
    await user.type(screen.getByLabelText('Work email'), 'grace@acme.io');
    await user.type(screen.getByLabelText('Password'), 'a long enough phrase');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await screen.findByRole('heading', { name: 'Check your inbox' });
    expect(body(view.calls.find((c) => c.method === 'POST'))).toMatchObject({
      invite_token: INVITE,
    });
    act(() => {
      window.location.hash = '#/invite/rly_inv_gone';
      window.dispatchEvent(new HashChangeEvent('hashchange', { newURL: window.location.href }));
    });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('expired, was revoked');
    });
  });
});

describe('v3 invite address without its token (REQ-732)', () => {
  it('REQ-732: a reload of #/invite asks for the emailed link again', async () => {
    await open('#/invite', {});
    expect(
      await screen.findByRole('heading', { name: 'Open your invite link' }),
    ).toBeInTheDocument();
  });
});

describe('v3 additions to sign-in (REQ-720, REQ-723)', () => {
  function signedOut(routes: Record<string, Responder>) {
    window.sessionStorage.removeItem('relay.token');
    window.location.hash = '#/sign-in';
    const tokens = createTokenStore(window.sessionStorage);
    const sessions = createSessionStore();
    const fake = fakeFetch({
      'GET /auth/methods': () => json(200, { local: true, oidc: false }),
      'GET /auth/session': () => apiError(401, 'unauthorized', 'No active session'),
      ...routes,
    });
    const client = createApiClient({ fetch: fake.fetch, tokens, onSessionEnded: sessions.ended });
    render(<App services={{ client, tokens, sessions }} queryClient={createQueryClient()} />);
  }

  it('REQ-720: sign-in links to sign-up, reset and each provider when the api offers them', async () => {
    signedOut({ 'GET /auth/options': () => json(200, OPTIONS) });
    expect(await screen.findByRole('link', { name: 'Create an account' })).toHaveAttribute(
      'href',
      '#/signup',
    );
    expect(screen.getByRole('link', { name: 'Forgot your password?' })).toHaveAttribute(
      'href',
      '#/reset',
    );
    expect(screen.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      '/auth/google/start',
    );
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-723: an api without the v3 routes shows sign-in as before', async () => {
    signedOut({});
    await screen.findByRole('heading', { name: 'Sign in to Relay' });
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Create an account' })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('link', { name: 'Forgot your password?' })).not.toBeInTheDocument();
  });
});
