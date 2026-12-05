import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { InviteCreated, SessionView } from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { flowCookie, flowFrom } from '../../../src/lib/oidc-flow.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { startMockIdp, type MockAccount, type MockIdp } from '../../support/mock-oidc.js';

const REDIRECT = 'http://localhost:8080/auth/oidc/callback';
const FLOW_SET =
  /^__Host-relay_oidc=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}\.[1-9][0-9]{0,6}\.[0-9]{10}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/;
const FLOW_CLEARED = '__Host-relay_oidc=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax';

const oidcEnv = (idp: MockIdp): Record<string, string> => ({
  RELAY_PROFILE: 'production',
  RELAY_OIDC_LOGIN: 'true',
  RELAY_OIDC_ISSUER: idp.issuer,
  RELAY_OIDC_CLIENT_ID: idp.clientId,
  RELAY_OIDC_CLIENT_SECRET: idp.clientSecret,
  RELAY_OIDC_REDIRECT_URL: REDIRECT,
});

const setCookies = (h: string | string[] | undefined): string[] =>
  h === undefined ? [] : Array.isArray(h) ? h : [h];
const pairOf = (line: string | undefined): string => {
  const pair = line?.split(';')[0];
  if (pair === undefined) throw new Error('no cookie');
  return pair;
};

describe('OIDC sign-in (production profile, RELAY_OIDC_LOGIN on, local login off)', () => {
  let idp: MockIdp;
  let h: ApiHarness;
  const logLines: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    h = await startApi({
      env: oidcEnv(idp),
      logger: pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    });
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  async function ssoUser(
    workspaceRole: WorkspaceRole | null = 'owner',
  ): Promise<{ id: string; email: string }> {
    seq += 1;
    const email = `sso${String(seq)}@example.com`;
    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const res = await admin.createSsoOnly({
      email,
      displayName: null,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole,
    });
    if (!res.ok) throw new Error(res.error.message);
    return { id: res.value.userId, email };
  }

  /** The browser's start: the provider's URL and the flow cookie to send back. */
  async function start(): Promise<{ location: string; flow: string }> {
    const res = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
    expect(res.statusCode).toBe(302);
    const [flow] = setCookies(res.headers['set-cookie']);
    expect(flow).toMatch(FLOW_SET);
    return { location: String(res.headers.location), flow: pairOf(flow) };
  }

  function callback(query: string, cookie?: string) {
    return h.app.inject({
      method: 'GET',
      url: `/auth/oidc/callback?${query}`,
      headers: cookie === undefined ? {} : { cookie },
    });
  }

  async function signIn(account: MockAccount, tamper?: Parameters<MockIdp['authorize']>[2]) {
    const s = await start();
    return callback(idp.authorize(s.location, account, tamper), s.flow);
  }

  function expectRefused(res: Awaited<ReturnType<typeof callback>>, error: string): void {
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/console/#/sign-in?error=${error}`);
    expect(setCookies(res.headers['set-cookie'])).toEqual([FLOW_CLEARED]);
  }

  it('REQ-435: a previously linked OIDC account needs a matching verified claim in this session to join', async () => {
    const inviter = await ssoUser();
    const invited = await ssoUser(null);
    const account = { sub: 'req-435-recipient', email: invited.email, email_verified: true };
    await signIn(account);
    expect(
      await h.db
        .selectFrom('workspace_memberships')
        .select('user_id')
        .where('user_id', '=', invited.id)
        .executeTakeFirst(),
    ).toBeUndefined();
    const [ownerSession] = setCookies(
      (
        await signIn({
          sub: 'req-435-inviter',
          email: inviter.email,
          email_verified: true,
        })
      ).headers['set-cookie'],
    );
    const issue = await h.app.inject({
      method: 'POST',
      url: '/workspace/invites',
      headers: { cookie: pairOf(ownerSession), 'x-relay-csrf': '1' },
      payload: { email: invited.email, role: 'approver' },
    });
    expect(issue.statusCode).toBe(201);
    const { token } = InviteCreated.parse(issue.json());
    const redeemFrom = async (claim: MockAccount) => {
      const [cookie] = setCookies((await signIn(claim)).headers['set-cookie']);
      return h.app.inject({
        method: 'POST',
        url: '/workspace/invites/accept',
        headers: { cookie: pairOf(cookie), 'x-relay-csrf': '1' },
        payload: { token },
      });
    };
    expect((await redeemFrom({ ...account, email_verified: false })).statusCode).toBe(403);
    expect((await redeemFrom({ ...account, email: 'different@example.com' })).statusCode).toBe(403);
    const accepted = await redeemFrom({ ...account, email: invited.email.toUpperCase() });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json()).toMatchObject({ user_id: invited.id, role: 'approver' });
  });

  it('REQ-211: start redirects to the provider with PKCE S256, state and nonce, under no-store', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
    expect(res.statusCode).toBe(302);
    expect(res.headers['cache-control']).toBe('no-store');
    const url = new URL(String(res.headers.location));
    expect(`${url.origin}${url.pathname}`).toBe(`${idp.issuer}/authorize`);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toMatchObject({
      client_id: idp.clientId,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'openid email profile',
      code_challenge_method: 'S256',
    });
    expect(params['code_challenge']).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // REQ-276: the provider must have seen the person within the session's lifetime.
    expect(params['max_age']).toBe(String(12 * 3_600));
    const [flow] = setCookies(res.headers['set-cookie']);
    const [state, nonceSeed, verifier] = pairOf(flow).split('=')[1]?.split('.') ?? [];
    expect(url.searchParams.get('state')).toBe(state);
    expect(url.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.href).not.toContain(nonceSeed);
    expect(url.href).not.toContain(verifier);
    // Local login is off, so its route isn't there; the session routes are.
    expect((await h.app.inject({ method: 'POST', url: '/auth/login' })).statusCode).toBe(404);
    const methods = await h.app.inject({ method: 'GET', url: '/auth/methods' });
    expect(methods.statusCode).toBe(200);
    expect(JSON.parse(methods.body)).toEqual({ local: false, oidc: true });
  });

  it('REQ-211: an operator-created user signs in, linked once by verified email, then found by the link alone', async () => {
    const u = await ssoUser();
    const res = await signIn({
      sub: 'acct-1',
      email: u.email.toUpperCase(),
      email_verified: true,
      name: 'Sso One',
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/');
    expect(res.headers['cache-control']).toBe('no-store');
    const [session, cleared] = setCookies(res.headers['set-cookie']);
    expect(session).toMatch(
      /^__Host-relay_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=43(19\d|200); Secure; HttpOnly; SameSite=Lax$/,
    );
    expect(cleared).toBe(FLOW_CLEARED);
    const cookie = pairOf(session);
    const me = await h.app.inject({ method: 'GET', url: '/auth/session', headers: { cookie } });
    expect(SessionView.parse(JSON.parse(me.body))).toMatchObject({
      method: 'oidc',
      user: { id: u.id, email: u.email },
    });
    expect(
      (await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie } })).statusCode,
    ).toBe(200);
    const links = await h.db
      .selectFrom('user_identities')
      .selectAll()
      .where('user_id', '=', u.id)
      .execute();
    expect(links).toMatchObject([{ issuer: idp.issuer, subject: 'acct-1' }]);

    // The provider's email changed, even to nothing verified: the link still finds the user.
    const again = await signIn({
      sub: 'acct-1',
      email: 'moved@example.net',
      email_verified: false,
    });
    expect(again.headers.location).toBe('/console/');
    const joined = logLines.join('\n');
    expect(joined).not.toContain(u.email);
    expect(joined).not.toContain('moved@example.net');
    expect(joined).not.toContain(cookie.split('=')[1] ?? '');
    expect(logLines.some((l) => l.includes(u.id) && l.includes('"linked":true'))).toBe(true);
    expect(logLines.some((l) => l.includes(u.id) && l.includes('"linked":false'))).toBe(true);
  });

  it('REQ-276: an SSO sign-in ends the session the browser already held', async () => {
    const u = await ssoUser();
    const first = await signIn({ sub: 'acct-rotate', email: u.email, email_verified: true });
    const old = pairOf(setCookies(first.headers['set-cookie'])[0] ?? '');
    const s = await start();
    const second = await callback(
      idp.authorize(s.location, { sub: 'acct-rotate', email: u.email, email_verified: true }),
      `${s.flow}; ${old}`,
    );
    expect(second.headers.location).toBe('/console/');
    const fresh = pairOf(setCookies(second.headers['set-cookie'])[0] ?? '');
    expect(fresh).not.toBe(old);
    const gone = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: old } });
    expect(gone.statusCode).toBe(401);
    const kept = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: fresh } });
    expect(kept.statusCode).toBe(200);
    // Another person signing in in the same browser ends the first one's session too, and the
    // audit row says it was replaced, not logged out by hand.
    const other = await ssoUser();
    const s2 = await start();
    const third = await callback(
      idp.authorize(s2.location, {
        sub: 'acct-rotate-2',
        email: other.email,
        email_verified: true,
      }),
      `${s2.flow}; ${fresh}`,
    );
    expect(third.headers.location).toBe('/console/');
    const after = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: fresh } });
    expect(after.statusCode).toBe(401);
    // Both replaced sessions, by the users they belonged to, and nothing else from this test.
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['summary'])
      .where('area', '=', 'auth')
      .where('action', '=', 'logout')
      .where('actor_id', '=', u.id)
      .execute();
    expect(rows.map((r) => r.summary)).toEqual([
      { reason: 'replaced_on_sign_in' },
      { reason: 'replaced_on_sign_in' },
    ]);
  });

  it('REQ-276: an SSO sign-in without a second factor, or from a stale provider sign-in, is refused', async () => {
    const u = await ssoUser();
    const base = { sub: 'acct-mfa', email: u.email, email_verified: true };
    // One factor, none, two possession methods, and a value not in RFC 8176's lower case.
    const oneFactor: readonly (readonly string[] | null)[] = [
      ['pwd'],
      null,
      ['otp', 'sms'],
      ['MFA'],
    ];
    for (const amr of oneFactor) {
      const res = await signIn({ ...base, amr });
      expectRefused(res, 'mfa_required');
    }
    // Nothing was linked or opened on the way.
    const links = await h.db
      .selectFrom('user_identities')
      .selectAll()
      .where('user_id', '=', u.id)
      .execute();
    expect(links).toEqual([]);
    expect(logLines.some((l) => l.includes('the ID token shows no second factor'))).toBe(true);
    // A provider sign-in older than max_age, or none stated, fails openid-client's check.
    expectRefused(await signIn({ ...base, authAgeSeconds: 13 * 3_600 }), 'sso_failed');
    expectRefused(await signIn({ ...base, authAgeSeconds: null }), 'sso_failed');
    // Password plus a code, a passkey with a PIN, or the provider's own mfa all get in.
    for (const amr of [['pwd', 'otp'], ['hwk', 'pin'], ['mfa']]) {
      const ok = await signIn({ ...base, amr });
      expect(ok.headers.location, amr.join(',')).toBe('/console/');
    }
  });

  it('REQ-215: an OIDC sign-in is a success auth row; a refused callback is an anonymous failure row', async () => {
    const rows = () =>
      h.db
        .selectFrom('audit_events')
        .selectAll()
        .where('area', '=', 'auth')
        .orderBy('id')
        .execute();
    const before = (await rows()).length;
    const u = await ssoUser();
    const res = await signIn({ sub: 'acct-audit', email: u.email, email_verified: true });
    expect(res.headers.location).toBe('/console/');
    expectRefused(await callback('code=x&state=y'), 'sso_failed');
    // The refusal's row lands just after its redirect (D-303).
    await expect.poll(async () => (await rows()).length, { timeout: 5_000 }).toBe(before + 2);
    const got = (await rows()).slice(before);
    expect(got.map((r) => [r.action, r.outcome, r.actor_id, r.target_id])).toEqual([
      ['login', 'success', u.id, u.id],
      ['login', 'failure', null, null],
    ]);
    expect(got[0]?.summary).toMatchObject({ method: 'oidc', linked: true });
    expect(got[1]?.summary).toEqual({ method: 'oidc', reason: 'failed' });
  });

  it('REQ-211: a forged, replayed, stale or tampered callback is refused on the sign-in page', async () => {
    const u = await ssoUser();
    const account = { sub: 'acct-2', email: u.email, email_verified: true };
    // The state doesn't match the flow cookie: a callback this browser didn't start.
    expectRefused(await signIn(account, { state: 'x'.repeat(43) }), 'sso_failed');
    // No flow cookie at all: the code is never sent to the provider.
    const s = await start();
    const query = idp.authorize(s.location, account);
    const before = idp.tokenCalls();
    expectRefused(await callback(query), 'sso_failed');
    expect(idp.tokenCalls()).toBe(before);
    // A doubled flow cookie is no flow cookie.
    expectRefused(await callback(query, `${s.flow}; ${s.flow}`), 'sso_failed');
    // An ID token for another nonce, or signed with a key the provider doesn't publish.
    expectRefused(await signIn(account, { nonce: 'n'.repeat(43) }), 'sso_failed');
    expectRefused(await signIn(account, { foreignKey: true }), 'sso_failed');
    // An ID token from another issuer, for another client, or already expired.
    expectRefused(await signIn(account, { iss: 'https://evil.example.com' }), 'sso_failed');
    expectRefused(await signIn(account, { aud: 'another-client' }), 'sso_failed');
    expectRefused(await signIn(account, { expired: true }), 'sso_failed');
    // A flow cookie older than ten minutes, even with a good code.
    const old = await start();
    const flow = flowFrom(old.flow, Date.now());
    if (flow === null) throw new Error('Expected a fresh flow cookie');
    const stale = pairOf(flowCookie(flow, Date.now() - 11 * 60_000));
    expectRefused(await callback(idp.authorize(old.location, account), stale), 'sso_failed');
    // A code is good once: the first callback signs in, its replay is refused.
    const ok = await start();
    const good = idp.authorize(ok.location, account);
    expect((await callback(good, ok.flow)).headers.location).toBe('/console/');
    expectRefused(await callback(good, ok.flow), 'sso_failed');
    // The code and state never reach a log line.
    const code = new URLSearchParams(good).get('code') ?? '';
    expect(logLines.join('\n')).not.toContain(code);
    expect(logLines.some((l) => l.includes('/auth/oidc/callback?[Redacted]'))).toBe(true);
    // The provider's own error answer, such as the person pressing cancel.
    const cancel = await start();
    const st = new URL(cancel.location).searchParams.get('state') ?? '';
    expectRefused(await callback(`error=access_denied&state=${st}`, cancel.flow), 'sso_failed');
    const sessions = await h.db
      .selectFrom('sessions')
      .select('id')
      .where('user_id', '=', u.id)
      .execute();
    expect(sessions).toHaveLength(1);
  });

  it('REQ-211: only an existing, enabled user with a provider-verified email gets in', async () => {
    expectRefused(
      await signIn({ sub: 'stranger', email: 'nobody@example.com', email_verified: true }),
      'no_account',
    );
    const u = await ssoUser();
    expectRefused(
      await signIn({ sub: 'unverified', email: u.email, email_verified: false }),
      'no_account',
    );
    expectRefused(await signIn({ sub: 'no-claim', email: u.email }), 'no_account');
    expectRefused(await signIn({ sub: 'no-email', email_verified: true }), 'no_account');
    // Linked to one account at this provider, so a second account with the same email can't attach.
    expect(
      (await signIn({ sub: 'first', email: u.email, email_verified: true })).headers.location,
    ).toBe('/console/');
    expectRefused(
      await signIn({ sub: 'second', email: u.email, email_verified: true }),
      'no_account',
    );
    // A disabled user, linked or not, is refused.
    await h.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', u.id)
      .execute();
    expectRefused(await signIn({ sub: 'first' }), 'no_account');
    const v = await ssoUser();
    await h.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', v.id)
      .execute();
    expectRefused(await signIn({ sub: 'v', email: v.email, email_verified: true }), 'no_account');
    expect(
      await h.db
        .selectFrom('user_identities')
        .select('subject')
        .where('user_id', '=', v.id)
        .execute(),
    ).toEqual([]);
    // A local user (password and TOTP) is never linked by email, so the provider can't skip
    // their second factor; once an operator links them by hand, the link signs them in.
    const local = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    }).create({
      email: 'local-only@example.com',
      displayName: null,
      password: 'correct horse battery staple',
      orgId: DEFAULT_ORG_ID,
      orgRole: 'owner',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'owner',
    });
    if (!local.ok) throw new Error(local.error.message);
    expectRefused(
      await signIn({ sub: 'local', email: 'local-only@example.com', email_verified: true }),
      'no_account',
    );
    await h.db
      .insertInto('user_identities')
      .values({ issuer: idp.issuer, subject: 'local', user_id: local.value.userId })
      .execute();
    expect((await signIn({ sub: 'local' })).headers.location).toBe('/console/');
  });

  it('REQ-211: a callback query over 4 KiB is refused without a token call', async () => {
    const s = await start();
    const before = idp.tokenCalls();
    expectRefused(await callback(`code=${'a'.repeat(5_000)}&state=x`, s.flow), 'sso_failed');
    expect(idp.tokenCalls()).toBe(before);
  });

  it('REQ-436: an OIDC callback rejects an auth_time older than the max_age sent by another replica', async () => {
    const user = await ssoUser('viewer');
    const account = { sub: user.id, email: user.email, email_verified: true };
    const replica = await startApi({
      database: h.tdb,
      env: { ...oidcEnv(idp), RELAY_SESSION_ABSOLUTE_HOURS: '1' },
    });
    try {
      const authorize = async (authAgeSeconds: number) => {
        const response = await replica.app.inject({ url: '/auth/oidc/start' });
        const location = String(response.headers.location);
        expect(new URL(location).searchParams.get('max_age')).toBe('3600');
        const flow = pairOf(setCookies(response.headers['set-cookie'])[0]);
        return callback(idp.authorize(location, { ...account, authAgeSeconds }), flow);
      };
      expectRefused(await authorize(2 * 3_600), 'sso_failed');
      expect((await authorize(1_800)).headers.location).toBe('/console/');
    } finally {
      await replica.close();
    }
  });

  it('REQ-436: requires Relay TOTP enrolment for privileged OIDC users and their existing sessions', async () => {
    const owner = await ssoUser();
    const admin = await ssoUser('admin');
    const viewer = await ssoUser('viewer');
    const account = (user: { id: string; email: string }) => ({
      sub: user.id,
      email: user.email,
      email_verified: true,
    });
    const cookieFor = async (user: { id: string; email: string }) => {
      const response = await signIn(account(user));
      expect(response.headers.location).toBe('/console/');
      return pairOf(setCookies(response.headers['set-cookie'])[0]);
    };
    const ownerCookie = await cookieFor(owner);
    const viewerCookie = await cookieFor(viewer);
    const settingUrl = '/settings/runtime/require_totp_for_admins';
    const read = (url: string, cookie: string) =>
      h.app.inject({ method: 'GET', url, headers: { cookie } });
    expect((await read(settingUrl, ownerCookie)).statusCode).toBe(200);
    expect(
      (
        await h.app.inject({
          method: 'PUT',
          url: settingUrl,
          headers: { cookie: ownerCookie, 'x-relay-csrf': '1' },
          payload: { version: 0, value: 1 },
        })
      ).statusCode,
    ).toBe(200);
    expectRefused(await signIn(account(owner)), 'totp_enrolment_required');
    expectRefused(await signIn(account(admin)), 'totp_enrolment_required');
    expect((await read(settingUrl, ownerCookie)).statusCode).toBe(403);
    expect((await read('/runs', await cookieFor(viewer))).statusCode).toBe(200);
    await h.db
      .updateTable('workspace_memberships')
      .set({ role: 'admin' })
      .where('workspace_id', '=', DEFAULT_WORKSPACE_ID)
      .where('user_id', '=', viewer.id)
      .execute();
    expect((await read(settingUrl, viewerCookie)).statusCode).toBe(403);
    const enrolled = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    }).create({
      email: 'enrolled-admin@example.com',
      displayName: null,
      password: 'correct horse battery staple',
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'admin',
    });
    if (!enrolled.ok) throw new Error(enrolled.error.message);
    const { userId } = enrolled.value;
    await h.db
      .insertInto('user_identities')
      .values({ issuer: idp.issuer, subject: userId, user_id: userId })
      .execute();
    const enrolledCookie = await cookieFor({ id: userId, email: 'enrolled-admin@example.com' });
    expect((await read(settingUrl, enrolledCookie)).statusCode).toBe(200);
  });
});

describe('OIDC sign-in with the provider down', () => {
  let idp: MockIdp;
  let h: ApiHarness;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    idp.setDown(true);
    h = await startApi({ env: oidcEnv(idp) });
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  it('REQ-211: the api starts and stays up; start sends the browser back with sso_unavailable until the provider returns', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    const down = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
    expect(down.statusCode).toBe(302);
    expect(down.headers.location).toBe('/console/#/sign-in?error=sso_unavailable');
    idp.setDown(false);
    const up = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
    expect(String(up.headers.location)).toMatch(new RegExp(`^${idp.issuer}/authorize\\?`));
    // Down again after discovery: the keys or the token endpoint can't be reached mid-callback.
    for (const only of ['/jwks', '/token'] as const) {
      const s = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
      const flow = String(s.headers['set-cookie']).split(';')[0] ?? '';
      const query = idp.authorize(String(s.headers.location), { sub: 'x', email_verified: true });
      idp.setDown(true, only);
      const res = await h.app.inject({
        method: 'GET',
        url: `/auth/oidc/callback?${query}`,
        headers: { cookie: flow },
      });
      idp.setDown(false);
      expect(res.headers.location, only).toBe('/console/#/sign-in?error=sso_unavailable');
    }
  });
});

describe('OIDC sign-in with RELAY_OIDC_MFA=idp (production)', () => {
  let idp: MockIdp;
  let h: ApiHarness;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    h = await startApi({ env: { ...oidcEnv(idp), RELAY_OIDC_MFA: 'idp' } });
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  it('REQ-276: the operator can state the provider enforces MFA, and a one-factor amr then gets in', async () => {
    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const created = await admin.createSsoOnly({
      email: 'idp-mfa@example.com',
      displayName: null,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'owner',
    });
    expect(created.ok).toBe(true);
    const s = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
    // The operator's word covers the second factor, not how recent the provider sign-in is.
    expect(new URL(String(s.headers.location)).searchParams.get('max_age')).toBe(
      String(12 * 3_600),
    );
    const flow = pairOf(setCookies(s.headers['set-cookie'])[0]);
    const res = await h.app.inject({
      method: 'GET',
      url: `/auth/oidc/callback?${idp.authorize(String(s.headers.location), {
        sub: 'acct-idp',
        email: 'idp-mfa@example.com',
        email_verified: true,
        amr: ['pwd'],
      })}`,
      headers: { cookie: flow },
    });
    expect(res.headers.location).toBe('/console/');
  });
});
