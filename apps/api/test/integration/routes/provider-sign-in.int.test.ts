import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Account, ErrorBody } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { OidcRejectedError } from '../../../src/lib/oidc-client.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import {
  GOOGLE_ISSUER,
  type ProviderAccount,
  type SignInProviderClient,
} from '../../../src/lib/sign-in-providers.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const CSRF = { 'x-relay-csrf': '1' };
const hasher = createArgon2Hasher();

/** A provider that signs in whichever account the callback's `code` names. */
const accounts = new Map<string, ProviderAccount>();
const fakeGoogle: SignInProviderClient = {
  name: 'google',
  issuer: GOOGLE_ISSUER,
  begin: (flow) =>
    Promise.resolve(new URL(`https://accounts.example.test/auth?state=${flow.state}`)),
  finish(query, flow) {
    const q = new URLSearchParams(query);
    if (q.get('state') !== flow.state) throw new OidcRejectedError('state does not match');
    const account = accounts.get(q.get('code') ?? '');
    if (account === undefined) throw new OidcRejectedError('code refused');
    return Promise.resolve(account);
  },
};

function googleAccount(email: string | null, emailLinkable = email !== null): string {
  const code = randomUUID();
  accounts.set(code, {
    issuer: GOOGLE_ISSUER,
    subject: randomUUID(),
    verifiedEmail: email,
    emailLinkable,
    name: 'Ada',
  });
  return code;
}

/** Signs in whoever `code` names, at GitHub's path; only so a mismatched callback can be tried. */
const fakeGithub: SignInProviderClient = {
  ...fakeGoogle,
  name: 'github',
  issuer: 'https://github.com',
};

function setCookies(res: {
  headers: Record<string, string | string[] | number | undefined>;
}): string[] {
  const raw = res.headers['set-cookie'];
  if (Array.isArray(raw)) return raw;
  return typeof raw === 'string' ? [raw] : [];
}
const pair = (line: string | undefined): string => line?.split(';')[0] ?? '';
const named = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`));

async function newUser(
  h: ApiHarness,
  opts: { password?: boolean; totp?: boolean; verified?: boolean } = {},
) {
  const id = `usr_${randomUUID()}`;
  const email = `${randomUUID().slice(0, 8)}@example.com`;
  await h.db
    .insertInto('users')
    .values({ id, email, email_verified_at: opts.verified === false ? null : new Date() })
    .execute();
  if (opts.password !== false) {
    await h.db
      .insertInto('user_credentials')
      .values({
        user_id: id,
        password_hash: await hasher.hash('correct horse battery staple'),
        totp_secret: opts.totp === true ? randomBytes(20) : null,
      })
      .execute();
  }
  return { id, email };
}

async function sessionFor(h: ApiHarness, userId: string, minutesOld = 0): Promise<string> {
  const minted = mintSessionToken();
  await h.db
    .insertInto('sessions')
    .values({
      id: `ses_${randomUUID()}`,
      token_sha256: minted.tokenSha256,
      user_id: userId,
      method: 'local',
      created_at: new Date(Date.now() - minutesOld * 60_000),
      expires_at: new Date(Date.now() + 600_000),
    })
    .execute();
  return pair(sessionCookie(minted.token, 600));
}

describe('Google and GitHub sign-in in multi mode (REQ-722, D-2134)', () => {
  let h: ApiHarness;
  const logLines: string[] = [];

  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TENANCY: 'multi',
        RELAY_DEMO_TOKEN: '',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
        RELAY_LOCAL_LOGIN: 'true',
      },
      signInProviders: [fakeGoogle, fakeGithub],
      logger: pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  /** Starts a flow and follows the callback with `code`; returns the callback's answer. */
  async function signIn(
    code: string,
    opts: {
      intent?: string;
      invite?: string;
      cookie?: string;
      tamper?: boolean;
      callbackAt?: 'google' | 'github';
    } = {},
  ) {
    const query = new URLSearchParams({
      ...(opts.intent === undefined ? {} : { intent: opts.intent }),
      ...(opts.invite === undefined ? {} : { invite: opts.invite }),
    });
    const start = await h.app.inject({
      method: 'GET',
      url: `/auth/google/start?${query.toString()}`,
      headers: opts.cookie === undefined ? {} : { cookie: opts.cookie },
    });
    expect(start.statusCode, start.body).toBe(302);
    const state = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
    const flow = pair(named(setCookies(start), '__Host-relay_provider'));
    const cookie = [flow, opts.cookie].filter((c) => c !== undefined && c !== '').join('; ');
    return h.app.inject({
      method: 'GET',
      url: `/auth/${opts.callbackAt ?? 'google'}/callback?code=${code}&state=${opts.tamper === true ? 'x' + state.slice(1) : state}`,
      headers: { cookie },
    });
  }

  it('REQ-722: the first Google sign-in links an account without TOTP by its verified email', async () => {
    const u = await newUser(h);
    const code = googleAccount(u.email);
    const res = await signIn(code);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/');
    const session = pair(named(setCookies(res), '__Host-relay_session'));
    expect(session).not.toBe('');
    const account = await h.app.inject({
      method: 'GET',
      url: '/account',
      headers: { cookie: session },
    });
    expect(Account.parse(JSON.parse(account.body)).identities).toMatchObject([
      { provider: 'google', email: u.email },
    ]);
    // Later sign-ins find it by subject, whatever the email says.
    const again = accounts.get(code);
    if (again !== undefined) accounts.set(code, { ...again, verifiedEmail: null });
    expect((await signIn(code)).headers.location).toBe('/console/');
  });

  it('REQ-722: an account with TOTP is never linked by email', async () => {
    const u = await newUser(h, { totp: true });
    const res = await signIn(googleAccount(u.email));
    expect(res.headers.location).toBe('/console/#/sign-in?error=link_required');
    expect(named(setCookies(res), '__Host-relay_session')).toBeUndefined();
  });

  it('REQ-722: no matching account, or no verified email, signs no one in', async () => {
    const res = await signIn(googleAccount(`${randomUUID().slice(0, 8)}@example.com`));
    expect(res.headers.location).toBe('/console/#/sign-in?error=no_account');
    const unverified = await signIn(googleAccount(null));
    expect(unverified.headers.location).toBe('/console/#/sign-in?error=no_account');
    const invite = `rly_inv_${randomBytes(32).toString('base64url')}`;
    const signup = await signIn(googleAccount(null), { intent: 'signup', invite });
    expect(signup.headers.location).toBe(`/console/#/signup?error=no_account&invite=${invite}`);
  });

  it('REQ-722: an invite in the flow is carried to the console once signed in', async () => {
    const u = await newUser(h);
    const invite = `rly_inv_${randomBytes(32).toString('base64url')}`;
    const res = await signIn(googleAccount(u.email), { invite });
    expect(res.headers.location).toBe(`/console/#/invite/${invite}`);
  });

  it('REQ-722: a forged or replayed callback is refused and clears the flow cookie', async () => {
    const u = await newUser(h);
    const tampered = await signIn(googleAccount(u.email), { tamper: true });
    expect(tampered.headers.location).toBe('/console/#/sign-in?error=sso_failed');
    expect(named(setCookies(tampered), '__Host-relay_provider')).toContain('Max-Age=0');
    const bare = await h.app.inject({
      method: 'GET',
      url: `/auth/google/callback?code=${googleAccount(u.email)}&state=abc`,
    });
    expect(bare.headers.location).toBe('/console/#/sign-in?error=sso_failed');
  });

  it("REQ-722: a callback at the other provider's path is refused", async () => {
    const u = await newUser(h);
    const other = await signIn(googleAccount(u.email), { callbackAt: 'github' });
    expect(other.headers.location).toBe('/console/#/sign-in?error=sso_failed');
  });

  it('REQ-722: an email links only when the provider still vouches for it and Relay verified it', async () => {
    const u = await newUser(h);
    const stale = await signIn(googleAccount(u.email, false));
    expect(stale.headers.location).toBe('/console/#/sign-in?error=link_required');
    const unproved = await newUser(h, { verified: false });
    const res = await signIn(googleAccount(unproved.email));
    expect(res.headers.location).toBe('/console/#/sign-in?error=link_required');
    expect(named(setCookies(res), '__Host-relay_session')).toBeUndefined();
  });

  it('REQ-722: the code, state and invite never reach the request log', async () => {
    const u = await newUser(h);
    const invite = `rly_inv_${randomBytes(32).toString('base64url')}`;
    const code = googleAccount(u.email);
    await signIn(code, { invite });
    const joined = logLines.join('\n');
    expect(joined).not.toContain(code);
    expect(joined).not.toContain(invite);
    expect(joined).toContain('/auth/google/callback?[Redacted]');
  });

  it('REQ-722: a bad intent or invite answers 400', async () => {
    expect(
      (await h.app.inject({ method: 'GET', url: '/auth/google/start?intent=admin' })).statusCode,
    ).toBe(400);
    expect(
      (await h.app.inject({ method: 'GET', url: '/auth/google/start?invite=nope' })).statusCode,
    ).toBe(400);
  });

  it('REQ-722: linking from the account page needs a session, and a taken account is refused', async () => {
    const noSession = await h.app.inject({ method: 'GET', url: '/auth/google/start?intent=link' });
    expect(noSession.headers.location).toBe('/console/#/sign-in');
    // A session older than 10 minutes signs in again first, so a stolen one can't add a method.
    const old = await newUser(h);
    const stale = await h.app.inject({
      method: 'GET',
      url: '/auth/google/start?intent=link',
      headers: { cookie: await sessionFor(h, old.id, 11) },
    });
    expect(stale.headers.location).toBe('/console/#/settings/account?error=reauth_required');

    const u = await newUser(h, { totp: true });
    const cookie = await sessionFor(h, u.id);
    const code = googleAccount('ada.personal@gmail.com');
    const linked = await signIn(code, { intent: 'link', cookie });
    expect(linked.headers.location).toBe('/console/#/settings/account?linked=google');
    const account = Account.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: '/account', headers: { cookie } })).body,
      ),
    );
    expect(account.identities).toMatchObject([
      { provider: 'google', email: 'ada.personal@gmail.com' },
    ]);
    // The same Google account can't be linked to a second Relay user.
    const other = await newUser(h);
    const taken = await signIn(code, { intent: 'link', cookie: await sessionFor(h, other.id) });
    expect(taken.headers.location).toBe('/console/#/settings/account?error=identity_taken');
    // And a user with a Google link can't add a second Google account.
    const second = await signIn(googleAccount('ada.work@gmail.com'), { intent: 'link', cookie });
    expect(second.headers.location).toBe('/console/#/settings/account?error=identity_taken');
  });

  it('REQ-722: unlinking keeps at least one way to sign in', async () => {
    const withPassword = await newUser(h);
    const cookie = await sessionFor(h, withPassword.id);
    const elsewhere = await sessionFor(h, withPassword.id);
    await signIn(googleAccount('linked.one@gmail.com'), { intent: 'link', cookie });
    const del = (c: string, headers: Record<string, string> = CSRF) =>
      h.app.inject({
        method: 'DELETE',
        url: '/account/identities/google',
        headers: { ...headers, cookie: c },
      });
    expect((await del(cookie, {})).statusCode).toBe(403);
    // An older session can't unlink, since unlinking ends every other session.
    const stale = await sessionFor(h, withPassword.id, 11);
    expect((await del(stale)).statusCode).toBe(403);
    expect((await del(cookie)).statusCode).toBe(204);
    // Every other session ends with the link, those it opened included.
    for (const c of [elsewhere, stale]) {
      expect(
        (await h.app.inject({ method: 'GET', url: '/account', headers: { cookie: c } })).statusCode,
      ).toBe(401);
    }
    expect(
      (await h.app.inject({ method: 'GET', url: '/account', headers: { cookie } })).statusCode,
    ).toBe(200);
    const gone = await del(cookie);
    expect(gone.statusCode).toBe(404);

    const providerOnly = await newUser(h, { password: false });
    const only = await sessionFor(h, providerOnly.id);
    await signIn(googleAccount('linked.two@gmail.com'), { intent: 'link', cookie: only });
    const refused = await del(only);
    expect(refused.statusCode).toBe(409);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error.code).toBe('last_sign_in_method');
  });
});

describe('Google and GitHub sign-in elsewhere (REQ-722)', () => {
  it('REQ-722: the graded api and single mode have no provider routes', async () => {
    const graded = await startApi({ signInProviders: [fakeGoogle] });
    try {
      expect(
        (await graded.app.inject({ method: 'GET', url: '/auth/google/start' })).statusCode,
      ).toBe(404);
    } finally {
      await graded.close();
    }
    const single = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
      signInProviders: [fakeGoogle],
    });
    try {
      expect(
        (await single.app.inject({ method: 'GET', url: '/auth/google/start' })).statusCode,
      ).toBe(404);
    } finally {
      await single.close();
    }
  });
});
