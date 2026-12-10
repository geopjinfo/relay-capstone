import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TotpEnrolment } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { base32Decode } from '../../support/base32.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const step = (): number => Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);
const hasher = createArgon2Hasher();

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;

function cookieOf(setCookie: string | string[] | undefined): string {
  const line = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const pair = line?.split(';')[0];
  if (pair === undefined) throw new Error('no Set-Cookie');
  return pair;
}

/** A local user who owns an org with `coOwner` true: then someone else owns it too. */
async function member(h: ApiHarness, opts: { coOwner?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8);
  const id = `usr_${randomUUID()}`;
  const orgId = `org_${suffix}`;
  const email = `${suffix}@example.com`;
  await h.db.insertInto('organizations').values({ id: orgId, name: suffix }).execute();
  await h.db.insertInto('users').values({ id, email, email_verified_at: new Date() }).execute();
  await h.db
    .insertInto('user_credentials')
    .values({ user_id: id, password_hash: await hasher.hash(PASSWORD), totp_secret: null })
    .execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: id, org_id: orgId, role: 'owner' })
    .execute();
  const otherId = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id: otherId, email: `other-${email}` })
    .execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: otherId, org_id: orgId, role: opts.coOwner === false ? 'member' : 'owner' })
    .execute();
  return { id, email, orgId, otherId };
}

describe('deleting an account in multi mode (REQ-726, D-2138)', () => {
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
  const signedIn = async (email: string) => {
    const res = await login(email);
    expect(res.statusCode, res.body).toBe(200);
    return cookieOf(res.headers['set-cookie']);
  };
  const call = (method: 'POST' | 'DELETE', url: string, cookie: string, body: unknown) =>
    h.app.inject({ method, url, headers: { ...JSON_CSRF, cookie }, payload: JSON.stringify(body) });
  const exists = async (id: string) =>
    (await h.db.selectFrom('users').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;

  it('REQ-726: the email typed again deletes the account, ends its sessions and revokes the keys it made', async () => {
    const u = await member(h);
    const cookie = await signedIn(u.email);
    const keyId = `key_${randomUUID().slice(0, 8)}`;
    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: keyId,
      name: 'deletion test',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: u.id,
      expiresAt: null,
    });
    const res = await call('DELETE', '/account', cookie, { confirm_email: u.email.toUpperCase() });
    expect(res.statusCode, res.body).toBe(204);
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
    expect(await exists(u.id)).toBe(false);
    expect(await exists(u.otherId)).toBe(true);
    const sessions = await h.db
      .selectFrom('sessions')
      .select('id')
      .where('user_id', '=', u.id)
      .execute();
    expect(sessions).toHaveLength(0);
    const key = await h.db
      .selectFrom('api_keys')
      .select(['revoked_at', 'created_by_user_id'])
      .where('id', '=', keyId)
      .executeTakeFirstOrThrow();
    expect(key.revoked_at).not.toBeNull();
    expect(key.created_by_user_id).toBeNull();
    const creds = await h.db
      .selectFrom('user_credentials')
      .select('user_id')
      .where('user_id', '=', u.id)
      .execute();
    expect(creds).toHaveLength(0);
    const audit = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', u.id)
      .where('action', '=', 'account_deleted')
      .execute();
    expect(audit).toHaveLength(1);
    expect((await login(u.email)).statusCode).toBe(401);
    // The old cookie no longer works anywhere.
    const after = await h.app.inject({
      method: 'GET',
      url: '/account',
      headers: { ...CSRF, cookie },
    });
    expect(after.statusCode).toBe(401);
  });

  it("REQ-726: an email that doesn't match leaves the account alone", async () => {
    const u = await member(h);
    const cookie = await signedIn(u.email);
    const res = await call('DELETE', '/account', cookie, { confirm_email: `x${u.email}` });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('invalid_request');
    expect(await exists(u.id)).toBe(true);
  });

  it('REQ-726: the only owner of an org is refused with sole_org_owner until someone else owns it', async () => {
    const u = await member(h, { coOwner: false });
    const cookie = await signedIn(u.email);
    const res = await call('DELETE', '/account', cookie, { confirm_email: u.email });
    expect(res.statusCode).toBe(409);
    expect(codeOf(res.body)).toBe('sole_org_owner');
    expect(await exists(u.id)).toBe(true);
    await h.db
      .updateTable('org_memberships')
      .set({ role: 'owner' })
      .where('user_id', '=', u.otherId)
      .execute();
    expect((await call('DELETE', '/account', cookie, { confirm_email: u.email })).statusCode).toBe(
      204,
    );
  });

  it('REQ-726: the only owner of a workspace is refused with sole_org_owner, even when the org has another owner', async () => {
    const u = await member(h);
    const ws = `ws_${randomUUID().slice(0, 8)}`;
    await h.db.insertInto('workspaces').values({ id: ws, org_id: u.orgId, name: ws }).execute();
    await h.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: ws, user_id: u.id, role: 'owner' })
      .execute();
    const cookie = await signedIn(u.email);
    const res = await call('DELETE', '/account', cookie, { confirm_email: u.email });
    expect(res.statusCode, res.body).toBe(409);
    expect(codeOf(res.body)).toBe('sole_org_owner');
    await h.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: ws, user_id: u.otherId, role: 'owner' })
      .execute();
    const done = await call('DELETE', '/account', cookie, { confirm_email: u.email });
    expect(done.statusCode, done.body).toBe(204);
    const left = await h.db
      .selectFrom('workspace_memberships')
      .select('user_id')
      .where('workspace_id', '=', ws)
      .execute();
    expect(left.map((r) => r.user_id)).toEqual([u.otherId]);
  });

  it('REQ-726: without TOTP, a session signed in over 10 minutes ago must sign in again', async () => {
    const u = await member(h);
    const cookie = await signedIn(u.email);
    await sql`UPDATE sessions SET created_at = now() - interval '11 minutes'
      WHERE user_id = ${u.id}`.execute(h.db);
    const res = await call('DELETE', '/account', cookie, { confirm_email: u.email });
    expect(res.statusCode).toBe(403);
    expect(await exists(u.id)).toBe(true);
  });

  it('REQ-726: with TOTP on, a current code is needed; a missing or wrong one is refused', async () => {
    const u = await member(h);
    let cookie = await signedIn(u.email);
    const begun = await call('POST', '/account/totp', cookie, { password: PASSWORD });
    const secret = base32Decode(TotpEnrolment.parse(JSON.parse(begun.body)).secret);
    const s = step();
    // Each code is used once, so the three steps a check accepts go to set-up, sign-in and delete.
    const confirmed = await call('POST', '/account/totp/confirm', cookie, {
      code: totpAt(secret, s - 1),
    });
    expect(confirmed.statusCode, confirmed.body).toBe(204);
    const fresh = await login(u.email, totpAt(secret, s));
    cookie = cookieOf(fresh.headers['set-cookie']);
    // An old session is fine here: the code proves the person has the app.
    await sql`UPDATE sessions SET created_at = now() - interval '1 hour'
      WHERE user_id = ${u.id}`.execute(h.db);

    const missing = await call('DELETE', '/account', cookie, { confirm_email: u.email });
    expect(codeOf(missing.body)).toBe('invalid_request');
    const wrong = await call('DELETE', '/account', cookie, {
      confirm_email: u.email,
      code: totpAt(secret, s - 6),
    });
    expect(codeOf(wrong.body)).toBe('totp_code_invalid');
    expect(await exists(u.id)).toBe(true);
    const done = await call('DELETE', '/account', cookie, {
      confirm_email: u.email,
      code: totpAt(secret, s + 1),
    });
    expect(done.statusCode, done.body).toBe(204);
    expect(await exists(u.id)).toBe(false);
  });

  it('REQ-726: wrong codes on delete feed the TOTP throttle', async () => {
    const u = await member(h);
    let cookie = await signedIn(u.email);
    const begun = await call('POST', '/account/totp', cookie, { password: PASSWORD });
    const secret = base32Decode(TotpEnrolment.parse(JSON.parse(begun.body)).secret);
    const s = step();
    await call('POST', '/account/totp/confirm', cookie, { code: totpAt(secret, s - 1) });
    cookie = cookieOf((await login(u.email, totpAt(secret, s))).headers['set-cookie']);
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await call('DELETE', '/account', cookie, {
        confirm_email: u.email,
        code: totpAt(secret, s - 8 - i),
      });
      codes.push(codeOf(res.body));
    }
    expect(codes.slice(0, 5)).toEqual(Array<string>(5).fill('totp_code_invalid'));
    expect(codes[5]).toBe('rate_limited');
    // Even the right code waits out the lock.
    const right = await call('DELETE', '/account', cookie, {
      confirm_email: u.email,
      code: totpAt(secret, s + 1),
    });
    expect(codeOf(right.body)).toBe('rate_limited');
    expect(await exists(u.id)).toBe(true);
  });

  it('REQ-217: deleting needs the CSRF header', async () => {
    const u = await member(h);
    const cookie = await signedIn(u.email);
    const res = await h.app.inject({
      method: 'DELETE',
      url: '/account',
      headers: { 'content-type': 'application/json', cookie },
      payload: JSON.stringify({ confirm_email: u.email }),
    });
    expect(res.statusCode).toBe(403);
    expect(await exists(u.id)).toBe(true);
  });
});
