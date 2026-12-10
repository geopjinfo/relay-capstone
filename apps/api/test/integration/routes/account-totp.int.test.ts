import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TotpEnrolment } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { base32Decode } from '../../support/base32.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const step = (): number => Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);
const hasher = createArgon2Hasher();

function cookieOf(setCookie: string | string[] | undefined): string {
  const line = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const pair = line?.split(';')[0];
  if (pair === undefined) throw new Error('no Set-Cookie');
  return pair;
}

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;

/**
 * A local user alone in an org of their own, with a password and no TOTP: how a multi-mode
 * sign-up leaves an account (D-V3-6). `password: false` leaves out the credentials entirely.
 */
async function loneUser(h: ApiHarness, opts: { password?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const id = `usr_${randomUUID()}`;
  const orgId = `org_${suffix}`;
  const email = `${suffix}@example.com`;
  await h.db.insertInto('organizations').values({ id: orgId, name: suffix }).execute();
  await h.db.insertInto('users').values({ id, email }).execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: id, org_id: orgId, role: 'owner' })
    .execute();
  if (opts.password !== false) {
    await h.db
      .insertInto('user_credentials')
      .values({ user_id: id, password_hash: await hasher.hash(PASSWORD), totp_secret: null })
      .execute();
  }
  return { id, email, orgId };
}

function inject(
  h: ApiHarness,
  method: 'POST' | 'DELETE',
  url: string,
  cookie: string,
  body?: unknown,
) {
  return h.app.inject({
    method,
    url,
    headers: body === undefined ? { ...CSRF, cookie } : { ...JSON_CSRF, cookie },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

describe('account TOTP in multi mode (REQ-725, D-2130)', () => {
  let h: ApiHarness;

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
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  const login = (email: string, code?: string) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify({
        email,
        password: PASSWORD,
        ...(code === undefined ? {} : { code }),
      }),
    });

  async function signedIn(email: string): Promise<string> {
    const res = await login(email);
    expect(res.statusCode, res.body).toBe(200);
    return cookieOf(res.headers['set-cookie']);
  }

  async function enrol(cookie: string): Promise<Buffer> {
    const begun = await inject(h, 'POST', '/account/totp', cookie);
    expect(begun.statusCode, begun.body).toBe(201);
    expect(begun.headers['cache-control']).toBe('no-store');
    const setup = TotpEnrolment.parse(JSON.parse(begun.body));
    return base32Decode(setup.secret);
  }

  it('REQ-725: an account without TOTP signs in on its password, then sets TOTP up with a code from its app', async () => {
    const u = await loneUser(h);
    const cookie = await signedIn(u.email);
    const begun = await inject(h, 'POST', '/account/totp', cookie);
    const setup = TotpEnrolment.parse(JSON.parse(begun.body));
    expect(setup.otpauth_uri).toContain(`secret=${setup.secret}`);
    expect(setup.otpauth_uri).toContain(encodeURIComponent(u.email));
    const secret = base32Decode(setup.secret);
    // TOTP isn't on until a code proves the app has the secret.
    expect((await login(u.email)).statusCode).toBe(200);

    const wrong = await inject(h, 'POST', '/account/totp/confirm', cookie, {
      code: totpAt(secret, step() - 5),
    });
    expect(wrong.statusCode).toBe(400);
    expect(codeOf(wrong.body)).toBe('totp_code_invalid');

    const s = step();
    const confirmed = await inject(h, 'POST', '/account/totp/confirm', cookie, {
      code: totpAt(secret, s),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(204);

    // Now the password alone is refused, the confirming code is spent, and a fresh one works.
    expect((await login(u.email)).statusCode).toBe(401);
    expect((await login(u.email, totpAt(secret, s))).statusCode).toBe(401);
    expect((await login(u.email, totpAt(secret, s + 1))).statusCode).toBe(200);

    const again = await inject(h, 'POST', '/account/totp', cookie);
    expect(again.statusCode).toBe(409);
    expect(codeOf(again.body)).toBe('totp_already_enabled');
    const audit = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', u.id)
      .where('action', '=', 'totp_enabled')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('REQ-725: a second set-up replaces the first, and a lapsed one is refused', async () => {
    const u = await loneUser(h);
    const cookie = await signedIn(u.email);
    const first = await enrol(cookie);
    const second = await enrol(cookie);
    const old = await inject(h, 'POST', '/account/totp/confirm', cookie, {
      code: totpAt(first, step()),
    });
    expect(codeOf(old.body)).toBe('totp_code_invalid');
    // The row's CHECK keeps expires_at after created_at, so the test backdates both.
    await sql`UPDATE totp_enrolments SET created_at = now() - interval '20 minutes',
      expires_at = now() - interval '1 second' WHERE user_id = ${u.id}`.execute(h.db);
    const lapsed = await inject(h, 'POST', '/account/totp/confirm', cookie, {
      code: totpAt(second, step()),
    });
    expect(lapsed.statusCode).toBe(400);
    expect(codeOf(lapsed.body)).toBe('totp_code_invalid');
  });

  it('REQ-725: turning TOTP off needs a current code and is refused once an org has another member', async () => {
    const u = await loneUser(h);
    const cookie = await signedIn(u.email);
    const secret = await enrol(cookie);
    const s = step();
    await inject(h, 'POST', '/account/totp/confirm', cookie, { code: totpAt(secret, s) });

    // The code that turned TOTP on can't turn it off.
    const reused = await inject(h, 'DELETE', '/account/totp', cookie, { code: totpAt(secret, s) });
    expect(codeOf(reused.body)).toBe('totp_code_invalid');

    const other = await loneUser(h);
    await h.db
      .insertInto('org_memberships')
      .values({ user_id: other.id, org_id: u.orgId, role: 'member' })
      .execute();
    const shared = await inject(h, 'DELETE', '/account/totp', cookie, {
      code: totpAt(secret, s + 1),
    });
    expect(shared.statusCode).toBe(409);
    expect(codeOf(shared.body)).toBe('totp_required');

    await h.db
      .deleteFrom('org_memberships')
      .where('user_id', '=', other.id)
      .where('org_id', '=', u.orgId)
      .execute();
    const off = await inject(h, 'DELETE', '/account/totp', cookie, { code: totpAt(secret, s + 1) });
    expect(off.statusCode, off.body).toBe(204);
    expect((await login(u.email)).statusCode).toBe(200);
    // Off already: nothing to prove.
    const twice = await inject(h, 'DELETE', '/account/totp', cookie, { code: '000000' });
    expect(twice.statusCode).toBe(204);
  });

  it('REQ-725: wrong codes are throttled per account', async () => {
    const u = await loneUser(h);
    const cookie = await signedIn(u.email);
    const secret = await enrol(cookie);
    for (let i = 0; i < 5; i += 1) {
      const res = await inject(h, 'POST', '/account/totp/confirm', cookie, {
        code: totpAt(secret, step() - 10 - i),
      });
      expect(res.statusCode).toBe(400);
    }
    const locked = await inject(h, 'POST', '/account/totp/confirm', cookie, {
      code: totpAt(secret, step()),
    });
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    // Sign-in has its own throttle key, so the guesses above don't lock the account out.
    expect((await login(u.email)).statusCode).toBe(200);
  });

  it('REQ-725: an account without a password has no TOTP to set up', async () => {
    const u = await loneUser(h, { password: false });
    const minted = mintSessionToken();
    await h.db
      .insertInto('sessions')
      .values({
        id: `ses_${randomUUID()}`,
        token_sha256: minted.tokenSha256,
        user_id: u.id,
        method: 'oidc',
        expires_at: new Date(Date.now() + 60_000),
      })
      .execute();
    const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
    const res = await inject(h, 'POST', '/account/totp', cookie);
    expect(res.statusCode).toBe(409);
    expect(codeOf(res.body)).toBe('password_required');
  });

  it('REQ-725: the account routes need a session and the CSRF header', async () => {
    const none = await h.app.inject({ method: 'POST', url: '/account/totp', headers: CSRF });
    expect(none.statusCode).toBe(401);
    const u = await loneUser(h);
    const cookie = await signedIn(u.email);
    const noCsrf = await h.app.inject({
      method: 'POST',
      url: '/account/totp',
      headers: { cookie },
    });
    expect(noCsrf.statusCode).toBe(403);
  });
});

describe('account TOTP in single mode (REQ-725)', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-725: single mode never signs in on a password alone and keeps TOTP on', async () => {
    const u = await loneUser(h);
    const res = await h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify({ email: u.email, password: PASSWORD }),
    });
    expect(res.statusCode).toBe(401);
    const minted = mintSessionToken();
    await h.db
      .insertInto('sessions')
      .values({
        id: `ses_${randomUUID()}`,
        token_sha256: minted.tokenSha256,
        user_id: u.id,
        method: 'local',
        expires_at: new Date(Date.now() + 60_000),
      })
      .execute();
    const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
    const off = await inject(h, 'DELETE', '/account/totp', cookie, { code: '123456' });
    expect(off.statusCode).toBe(409);
    expect(codeOf(off.body)).toBe('totp_required');
  });
});
