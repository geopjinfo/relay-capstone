import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Account, ErrorBody } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'violet kettle lantern meadow';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const hasher = createArgon2Hasher();

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;

function cookieOf(setCookie: string | string[] | undefined): string {
  const line = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const pair = line?.split(';')[0];
  if (pair === undefined) throw new Error('no Set-Cookie');
  return pair;
}

/** A user who owns an org of their own; `password: false` signs in through a provider only. */
async function loneUser(h: ApiHarness, opts: { password?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const id = `usr_${randomUUID()}`;
  const orgId = `org_${suffix}`;
  const email = `${suffix}@example.com`;
  await h.db
    .insertInto('organizations')
    .values({ id: orgId, name: `Org ${suffix}` })
    .execute();
  await h.db.insertInto('users').values({ id, email, email_verified_at: new Date() }).execute();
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
  return { id, email, orgId, suffix };
}

/** A session row made directly, as a provider sign-in would leave one. */
async function sessionFor(h: ApiHarness, userId: string, method: 'oidc' | 'local' = 'oidc') {
  const minted = mintSessionToken();
  await h.db
    .insertInto('sessions')
    .values({
      id: `ses_${randomUUID()}`,
      token_sha256: minted.tokenSha256,
      user_id: userId,
      method,
      expires_at: new Date(Date.now() + 600_000),
    })
    .execute();
  return sessionCookie(minted.token, 600).split(';')[0] ?? '';
}

function call(
  h: ApiHarness,
  method: 'GET' | 'PATCH' | 'POST',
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

async function accountOf(h: ApiHarness, cookie: string): Promise<Account> {
  const res = await call(h, 'GET', '/account', cookie);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  return Account.parse(JSON.parse(res.body));
}

describe('account page in multi mode (REQ-726, D-2132)', () => {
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

  const login = (email: string, password = PASSWORD) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify({ email, password }),
    });

  it('REQ-726: GET /account shows the profile, Google and GitHub links, and orgs only this user owns', async () => {
    const u = await loneUser(h);
    await h.db
      .insertInto('user_identities')
      .values([
        {
          issuer: 'https://accounts.google.com',
          subject: `g-${u.suffix}`,
          user_id: u.id,
          email: 'me@gmail.com',
        },
        { issuer: 'https://github.com', subject: `gh-${u.suffix}`, user_id: u.id },
        // An install's own OIDC issuer is not a link the person manages.
        { issuer: 'https://sso.example.com', subject: `s-${u.suffix}`, user_id: u.id },
      ])
      .execute();
    const a = await accountOf(h, await sessionFor(h, u.id));
    expect(a).toMatchObject({
      id: u.id,
      email: u.email,
      display_name: null,
      email_verified: true,
      has_password: true,
      totp_enabled: false,
      totp_required: false,
      sole_owner_of: [{ org_id: u.orgId, name: `Org ${u.suffix}` }],
    });
    expect(a.identities.map((i) => [i.provider, i.email]).sort()).toEqual([
      ['github', u.email],
      ['google', 'me@gmail.com'],
    ]);
  });

  it('REQ-726: TOTP shows as required once an org is shared, and a co-owner ends sole ownership', async () => {
    const u = await loneUser(h);
    const other = await loneUser(h);
    await h.db
      .insertInto('org_memberships')
      .values({ user_id: other.id, org_id: u.orgId, role: 'owner' })
      .execute();
    const a = await accountOf(h, await sessionFor(h, u.id));
    expect(a.totp_required).toBe(true);
    expect(a.sole_owner_of).toEqual([]);
    // A provider-only account has no password to protect with TOTP.
    const p = await loneUser(h, { password: false });
    await h.db
      .insertInto('org_memberships')
      .values({ user_id: p.id, org_id: u.orgId, role: 'admin' })
      .execute();
    const pa = await accountOf(h, await sessionFor(h, p.id));
    expect(pa).toMatchObject({ has_password: false, totp_required: false });
  });

  it('REQ-726: PATCH /account renames the person and answers with the account', async () => {
    const u = await loneUser(h);
    const cookie = await sessionFor(h, u.id);
    const res = await call(h, 'PATCH', '/account', cookie, { display_name: '  Ada Lovelace ' });
    expect(res.statusCode, res.body).toBe(200);
    expect(Account.parse(JSON.parse(res.body)).display_name).toBe('Ada Lovelace');
    expect((await accountOf(h, cookie)).display_name).toBe('Ada Lovelace');
    const blank = await call(h, 'PATCH', '/account', cookie, { display_name: '   ' });
    expect(blank.statusCode).toBe(400);
    const audit = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', u.id)
      .execute();
    expect(audit.map((r) => r.action)).toContain('account_renamed');
  });

  it('REQ-726: changing the password needs the current one and ends every other session', async () => {
    const u = await loneUser(h);
    const first = await login(u.email);
    expect(first.statusCode, first.body).toBe(200);
    const cookie = cookieOf(first.headers['set-cookie']);
    const elsewhere = cookieOf((await login(u.email)).headers['set-cookie']);

    const missing = await call(h, 'POST', '/account/password', cookie, {
      new_password: NEW_PASSWORD,
    });
    expect(missing.statusCode).toBe(400);
    expect(codeOf(missing.body)).toBe('invalid_request');
    const wrong = await call(h, 'POST', '/account/password', cookie, {
      current_password: 'not the password at all',
      new_password: NEW_PASSWORD,
    });
    expect(wrong.statusCode).toBe(400);
    expect(codeOf(wrong.body)).toBe('password_incorrect');
    const same = await call(h, 'POST', '/account/password', cookie, {
      current_password: PASSWORD,
      new_password: PASSWORD,
    });
    expect(same.statusCode).toBe(400);

    const changed = await call(h, 'POST', '/account/password', cookie, {
      current_password: PASSWORD,
      new_password: NEW_PASSWORD,
    });
    expect(changed.statusCode, changed.body).toBe(204);
    expect((await call(h, 'GET', '/account', cookie)).statusCode).toBe(200);
    expect((await call(h, 'GET', '/account', elsewhere)).statusCode).toBe(401);
    expect((await login(u.email)).statusCode).toBe(401);
    expect((await login(u.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('REQ-726: a new password may not contain the product name or part of the email', async () => {
    const u = await loneUser(h);
    const cookie = await sessionFor(h, u.id);
    const res = await call(h, 'POST', '/account/password', cookie, {
      current_password: PASSWORD,
      new_password: `my ${u.suffix} secret phrase`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(u.suffix);
  });

  it('REQ-726: wrong current passwords are throttled per account', async () => {
    const u = await loneUser(h);
    const cookie = await sessionFor(h, u.id);
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await call(h, 'POST', '/account/password', cookie, {
        current_password: `wrong guess number ${String(i)}`,
        new_password: NEW_PASSWORD,
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(codes[5]).toBe(429);
    // Its own throttle: sign-in on the right password still works.
    expect((await login(u.email)).statusCode).toBe(200);
  });

  it('REQ-726: an account that signs in through a provider adds a first password without a current one', async () => {
    const u = await loneUser(h, { password: false });
    const cookie = await sessionFor(h, u.id);
    const res = await call(h, 'POST', '/account/password', cookie, { new_password: NEW_PASSWORD });
    expect(res.statusCode, res.body).toBe(204);
    expect((await accountOf(h, cookie)).has_password).toBe(true);
    expect((await login(u.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('REQ-726: a provider-only account in a shared org that adds a password must then set TOTP up', async () => {
    const owner = await loneUser(h);
    const p = await loneUser(h, { password: false });
    await h.db
      .insertInto('org_memberships')
      .values({ user_id: p.id, org_id: owner.orgId, role: 'member' })
      .execute();
    const cookie = await sessionFor(h, p.id);
    expect((await accountOf(h, cookie)).totp_required).toBe(false);
    const res = await call(h, 'POST', '/account/password', cookie, { new_password: NEW_PASSWORD });
    expect(res.statusCode, res.body).toBe(204);
    expect(await accountOf(h, cookie)).toMatchObject({ has_password: true, totp_required: true });
  });

  it('REQ-726: a display name over 120 characters is refused', async () => {
    const u = await loneUser(h);
    const res = await call(h, 'PATCH', '/account', await sessionFor(h, u.id), {
      display_name: 'x'.repeat(121),
    });
    expect(res.statusCode).toBe(400);
  });

  it('REQ-726: the account routes need a session and the CSRF header', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/account', headers: CSRF })).statusCode).toBe(
      401,
    );
    const u = await loneUser(h);
    const cookie = await sessionFor(h, u.id);
    // A read is safe without the header; a change is refused.
    const read = await h.app.inject({ method: 'GET', url: '/account', headers: { cookie } });
    expect(read.statusCode).toBe(200);
    const res = await h.app.inject({
      method: 'PATCH',
      url: '/account',
      headers: { cookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ display_name: 'Mallory' }),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('account page on the graded profile (REQ-726)', () => {
  it('REQ-726: the graded api has no account page', async () => {
    const h = await startApi();
    try {
      expect(
        (await h.app.inject({ method: 'GET', url: '/account', headers: CSRF })).statusCode,
      ).toBe(404);
    } finally {
      await h.close();
    }
  });
});

describe('account page in single mode (REQ-726)', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-726: single mode keeps TOTP required and leaves adding passwords to the operator', async () => {
    const local = await loneUser(h);
    expect((await accountOf(h, await sessionFor(h, local.id, 'local'))).totp_required).toBe(true);
    const sso = await loneUser(h, { password: false });
    const cookie = await sessionFor(h, sso.id);
    const res = await call(h, 'POST', '/account/password', cookie, { new_password: NEW_PASSWORD });
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('forbidden');
  });

  it('REQ-726: single mode leaves removing accounts to the operator', async () => {
    const u = await loneUser(h, { password: false });
    const cookie = await sessionFor(h, u.id);
    const res = await h.app.inject({
      method: 'DELETE',
      url: '/account',
      headers: { ...JSON_CSRF, cookie },
      payload: JSON.stringify({ confirm_email: u.email }),
    });
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('forbidden');
  });
});
