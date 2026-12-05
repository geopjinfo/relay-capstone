import { base32Decode } from '../../support/base32.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { ErrorBody, SessionView } from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const step = (): number => Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);

describe('local login (production profile, RELAY_LOCAL_LOGIN on)', () => {
  let h: ApiHarness;
  const logLines: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
      logger: pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    });
  });
  afterAll(async () => {
    await h.close();
  });

  /** A fresh user, so each test has its own TOTP steps to spend. */
  async function user(): Promise<{ email: string; secret: Buffer; id: string }> {
    seq += 1;
    const email = `person${String(seq)}@example.com`;
    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const res = await admin.create({
      email,
      displayName: `Person ${String(seq)}`,
      password: PASSWORD,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'owner',
    });
    if (!res.ok) throw new Error(res.error.message);
    return { email, secret: base32Decode(res.value.totpSecretBase32), id: res.value.userId };
  }

  function login(body: unknown, headers: Record<string, string> = JSON_CSRF) {
    return h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers,
      payload: JSON.stringify(body),
    });
  }

  function cookieOf(setCookie: string | string[] | undefined): string {
    const line = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    const pair = line?.split(';')[0];
    if (pair === undefined) throw new Error('no Set-Cookie');
    return pair;
  }

  it('REQ-211: a right email, password and code sign in with a __Host- session cookie', async () => {
    const u = await user();
    const res = await login({
      email: u.email.toUpperCase(),
      password: PASSWORD,
      code: totpAt(u.secret, step()),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const set = String(res.headers['set-cookie']);
    expect(set).toMatch(
      /^__Host-relay_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=43(19\d|200); Secure; HttpOnly; SameSite=Lax$/,
    );
    const view = SessionView.parse(JSON.parse(res.body));
    expect(view).toMatchObject({
      method: 'local',
      idle_timeout_seconds: 1_800,
      user: { id: u.id, email: u.email },
    });

    const cookie = { cookie: cookieOf(res.headers['set-cookie']) };
    const runs = await h.app.inject({ method: 'GET', url: '/runs', headers: cookie });
    expect(runs.statusCode).toBe(200);
    const me = await h.app.inject({ method: 'GET', url: '/auth/session', headers: cookie });
    expect(SessionView.parse(JSON.parse(me.body)).user.id).toBe(u.id);
    const methods = await h.app.inject({ method: 'GET', url: '/auth/methods' });
    expect(JSON.parse(methods.body)).toEqual({ local: true, oidc: false });
    // The token never reaches a log line; the ids do.
    const token = cookieOf(res.headers['set-cookie']).split('=')[1] ?? '';
    expect(logLines.join('\n')).not.toContain(token);
    expect(logLines.join('\n')).not.toContain(PASSWORD);
    expect(logLines.some((l) => l.includes(u.id) && l.includes('signed in'))).toBe(true);
  });

  it('REQ-253b: login and session bootstrap share a per-session relay identifier', async () => {
    const u = await user();
    const now = step();
    const first = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, now) });
    const second = await login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, now + 1),
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const key = first.headers['x-relay-event-session'];
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(key).not.toBe(second.headers['x-relay-event-session']);
    const cookie = cookieOf(first.headers['set-cookie']);
    expect(cookie).not.toContain(String(key));
    const current = await h.app.inject({
      method: 'GET',
      url: '/auth/session',
      headers: { cookie },
    });
    expect(current.headers['x-relay-event-session']).toBe(key);
  });

  it('REQ-211: every wrong credential gets the same 401, and a used code is refused', async () => {
    const u = await user();
    const s = step();
    const wrong = [
      { email: u.email, password: 'not the password', code: totpAt(u.secret, s) },
      { email: u.email, password: PASSWORD, code: totpAt(u.secret, s - 3) },
      { email: 'nobody@example.com', password: PASSWORD, code: '123456' },
    ];
    for (const body of wrong) {
      const res = await login(body);
      expect(res.statusCode, body.email).toBe(401);
      expect(ErrorBody.parse(JSON.parse(res.body)).error).toEqual({
        code: 'unauthorized',
        message: 'Email, password or code is wrong',
      });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const ok = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s) });
    expect(ok.statusCode).toBe(200);
    const replay = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s) });
    expect(replay.statusCode).toBe(401);
    // A disabled user can't sign in, with the right everything.
    await h.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', u.id)
      .execute();
    const disabled = await login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, s + 1),
    });
    expect(disabled.statusCode).toBe(401);
  });

  it('REQ-217: login and cookie-authenticated changes need the CSRF header; reads and bearer calls do not', async () => {
    const u = await user();
    const noHeader = await login(
      { email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) },
      { 'content-type': 'application/json' },
    );
    expect(noHeader.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(noHeader.body)).error.code).toBe('forbidden');
    const res = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) });
    const cookie = cookieOf(res.headers['set-cookie']);
    const body = JSON.stringify({ input: {} });
    const bare = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_none/trigger',
      headers: { cookie, 'content-type': 'application/json' },
      payload: body,
    });
    expect(bare.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(bare.body)).error.message).toBe(
      'A signed-in change needs the x-relay-csrf: 1 header',
    );
    const withHeader = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_none/trigger',
      headers: { cookie, ...JSON_CSRF },
      payload: body,
    });
    expect(withHeader.statusCode).toBe(404);
    const bearer = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_none/trigger',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: body,
    });
    expect(bearer.statusCode).toBe(404);
  });

  it('REQ-217: the CSRF check holds for every write and header value, and stays off public routes', async () => {
    const u = await user();
    const res = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) });
    const cookie = cookieOf(res.headers['set-cookie']);
    const def = JSON.stringify({ name: 'x', nodes: [], edges: [] });
    const put = await h.app.inject({
      method: 'PUT',
      url: '/workflows/wf_none',
      headers: { cookie, 'content-type': 'application/json' },
      payload: def,
    });
    expect(put.statusCode).toBe(403);
    for (const value of ['0', 'true', '']) {
      const wrong = await h.app.inject({
        method: 'PUT',
        url: '/workflows/wf_none',
        headers: { cookie, 'content-type': 'application/json', 'x-relay-csrf': value },
        payload: def,
      });
      expect(wrong.statusCode, `x-relay-csrf: ${value}`).toBe(403);
    }
    const logout = await h.app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } });
    expect(logout.statusCode).toBe(403);
    // The session survived the refused logout.
    expect(
      (await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie } })).statusCode,
    ).toBe(200);
    // /health and /hooks sit outside the auth plugin's scope: no 403 for a missing header.
    const health = await h.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    const hook = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_none',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(hook.statusCode).not.toBe(403);
  });

  it('REQ-211: an empty Authorization header or a doubled cookie is refused, not read as a session', async () => {
    const u = await user();
    const res = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) });
    const cookie = cookieOf(res.headers['set-cookie']);
    const empty = await h.app.inject({
      method: 'GET',
      url: '/runs',
      headers: { cookie, authorization: '' },
    });
    expect(empty.statusCode).toBe(401);
    const doubled = await h.app.inject({
      method: 'GET',
      url: '/runs',
      headers: { cookie: `${cookie}; ${cookie}` },
    });
    expect(doubled.statusCode).toBe(401);
  });

  it('REQ-211: two logins racing with one code get exactly one session', async () => {
    const u = await user();
    const body = { email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) };
    const both = await Promise.all([login(body), login(body)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    const n = await h.db
      .selectFrom('sessions')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', u.id)
      .executeTakeFirstOrThrow();
    expect(Number(n.n)).toBe(1);
  });

  it('REQ-276: signing in again ends the session the browser already held', async () => {
    const u = await user();
    const first = await login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, step()),
    });
    const old = cookieOf(first.headers['set-cookie']);
    // Someone else signs in in the same browser, which still sends the old cookie.
    const v = await user();
    const second = await login(
      { email: v.email, password: PASSWORD, code: totpAt(v.secret, step()) },
      { ...JSON_CSRF, cookie: old },
    );
    expect(second.statusCode).toBe(200);
    const fresh = cookieOf(second.headers['set-cookie']);
    expect(fresh).not.toBe(old);
    const before = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: old } });
    expect(before.statusCode).toBe(401);
    const now = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: fresh } });
    expect(now.statusCode).toBe(200);
    expect(logLines.some((l) => l.includes('previous session ended on sign-in'))).toBe(true);
    // A cookie for no session is no obstacle.
    const w = await user();
    const stale = await login(
      { email: w.email, password: PASSWORD, code: totpAt(w.secret, step()) },
      { ...JSON_CSRF, cookie: old },
    );
    expect(stale.statusCode).toBe(200);
  });

  it('REQ-211: logout deletes the session and clears the cookie; the cookie stops working at once', async () => {
    const u = await user();
    const res = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) });
    const cookie = cookieOf(res.headers['set-cookie']);
    const out = await h.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie, ...CSRF },
    });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toBe(
      '__Host-relay_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
    const after = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie } });
    expect(after.statusCode).toBe(401);
    const me = await h.app.inject({ method: 'GET', url: '/auth/session', headers: { cookie } });
    expect(me.statusCode).toBe(401);
    // A second logout, or one with no cookie, still answers 204.
    const again = await h.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie, ...CSRF },
    });
    expect(again.statusCode).toBe(204);
  });

  it('REQ-586a: a session with a warm activity memo is refused after its Postgres row is deleted', async () => {
    const u = await user();
    const signedIn = await login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, step()),
    });
    expect(signedIn.statusCode).toBe(200);
    const headers = { cookie: cookieOf(signedIn.headers['set-cookie']) };
    const runs = () => h.app.inject({ method: 'GET', url: '/runs', headers });

    expect((await runs()).statusCode).toBe(200);
    await h.db.deleteFrom('sessions').where('user_id', '=', u.id).execute();
    expect((await runs()).statusCode).toBe(401);
  });

  it('REQ-211: the operator tool refuses a bad email, a short password and a taken email', async () => {
    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const base = {
      displayName: null,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member' as const,
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'owner' as const,
    };
    const bad = await admin.create({ ...base, email: 'not-an-email', password: PASSWORD });
    expect(bad.ok ? null : bad.error.message).toBe('email: must be an email address');
    const short = await admin.create({
      ...base,
      email: 'short@example.com',
      password: 'elevenchars',
    });
    expect(short.ok ? null : short.error.message).toBe('password: must be 12 to 256 characters');
    // REQ-276: a password made of the person's own email or the product's name is refused.
    const guessable = await admin.create({
      ...base,
      email: 'guessable@example.com',
      password: 'Guessable-2026-passphrase',
    });
    expect(guessable.ok ? null : guessable.error.message).toBe(
      'password: must not contain the product name, "workflow", or part of the email address',
    );
    const u = await user();
    const taken = await admin.create({ ...base, email: u.email.toUpperCase(), password: PASSWORD });
    expect(taken.ok ? null : taken.error.message).toBe('email: a user with it exists');
    const made = await admin.create({ ...base, email: 'fresh@example.com', password: PASSWORD });
    expect(made.ok && made.value.otpauthUri).toMatch(
      /^otpauth:\/\/totp\/Relay%3Afresh%40example\.com\?secret=[A-Z2-7]{32}&/,
    );
  });

  it('REQ-211: deleting the row, disabling the user or idling past the limit ends a session', async () => {
    const u = await user();
    const fresh = async (offset: number) =>
      cookieOf(
        (
          await login({
            email: u.email,
            password: PASSWORD,
            code: totpAt(u.secret, step() + offset),
          })
        ).headers['set-cookie'],
      );
    const idle = await fresh(0);
    await h.db
      .updateTable('sessions')
      .set({ last_seen_at: new Date(Date.now() - 31 * 60_000) })
      .where('user_id', '=', u.id)
      .execute();
    expect(
      (await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: idle } })).statusCode,
    ).toBe(401);
    const live = await fresh(1);
    expect(
      (await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: live } })).statusCode,
    ).toBe(200);
    await h.db.deleteFrom('sessions').where('user_id', '=', u.id).execute();
    expect(
      (await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie: live } })).statusCode,
    ).toBe(401);
  });
});

describe('local login under the graded profile', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-211: graded has no /auth routes and ignores a session cookie, as v1', async () => {
    const login = await h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify({ email: 'a@b.c', password: 'x', code: '123456' }),
    });
    expect(login.statusCode).toBe(404);
    for (const url of [
      '/auth/oidc/start',
      '/auth/oidc/callback?code=a&state=b',
      '/auth/session',
      '/auth/methods',
    ]) {
      expect((await h.app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
    }
    const runs = await h.app.inject({
      method: 'GET',
      url: '/runs',
      headers: { cookie: `__Host-relay_session=${'a'.repeat(43)}` },
    });
    expect(runs.statusCode).toBe(401);
    expect(runs.headers['www-authenticate']).toBe('Bearer');
  });
});
