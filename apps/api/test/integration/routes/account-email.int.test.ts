import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, SignInOptions } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { sql } from 'kysely';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { mintSessionToken } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'violet kettle lantern meadow';
const PUBLIC_URL = 'https://relay.example.test';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const hasher = createArgon2Hasher();

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;

async function person(
  h: ApiHarness,
  opts: { verified?: boolean; disabled?: boolean; password?: boolean } = {},
) {
  const suffix = randomUUID().slice(0, 8);
  const id = `usr_${randomUUID()}`;
  const email = `${suffix}@example.com`;
  await h.db
    .insertInto('users')
    .values({
      id,
      email,
      email_verified_at: opts.verified === true ? new Date() : null,
      disabled_at: opts.disabled === true ? new Date() : null,
    })
    .execute();
  if (opts.password !== false) await addPassword(h, id);
  return { id, email };
}

async function addPassword(h: ApiHarness, userId: string): Promise<void> {
  await h.db
    .insertInto('user_credentials')
    .values({ user_id: userId, password_hash: await hasher.hash(PASSWORD), totp_secret: null })
    .execute();
}

async function sessionsOf(h: ApiHarness, userId: string): Promise<number> {
  const rows = await h.db
    .selectFrom('sessions')
    .select('id')
    .where('user_id', '=', userId)
    .execute();
  return rows.length;
}

async function addSession(h: ApiHarness, userId: string): Promise<void> {
  await h.db
    .insertInto('sessions')
    .values({
      id: `ses_${randomUUID()}`,
      token_sha256: mintSessionToken().tokenSha256,
      user_id: userId,
      method: 'local',
      expires_at: new Date(Date.now() + 600_000),
    })
    .execute();
}

/** The queued emails to an address, newest first. */
async function mailTo(h: ApiHarness, email: string) {
  return h.db
    .selectFrom('email_outbox')
    .select(['template', 'subject', 'body_text'])
    .where('to_address', '=', email)
    .orderBy('created_at', 'desc')
    .execute();
}

/** The token in the newest link of `template` queued to the address. */
async function linkToken(h: ApiHarness, email: string, template: string): Promise<string> {
  const mail = (await mailTo(h, email)).find((m) => m.template === template);
  const match = /token=([A-Za-z0-9_-]{43})/.exec(mail?.body_text ?? '');
  if (match?.[1] === undefined) throw new Error(`no ${template} link to ${email}`);
  return match[1];
}

describe('emailed reset and verify links in multi mode (REQ-721, REQ-723, D-2136)', () => {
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
        RELAY_PUBLIC_URL: PUBLIC_URL,
        RELAY_TERMS_VERSION: '2026-12-09',
      },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  const post = (url: string, body: unknown, headers: Record<string, string> = JSON_CSRF) =>
    h.app.inject({ method: 'POST', url, headers, payload: JSON.stringify(body) });
  const login = (email: string, password: string) => post('/auth/login', { email, password });

  it('REQ-720: GET /auth/options says what this install offers', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(SignInOptions.parse(JSON.parse(res.body))).toEqual({
      tenancy: 'multi',
      local: true,
      oidc: false,
      providers: [],
      signup: true,
      password_reset: true,
      captcha_site_key: null,
      terms_version: '2026-12-09',
    });
  });

  it('REQ-723: a reset link sets a new password, ends every session and verifies the address', async () => {
    const u = await person(h);
    await addSession(h, u.id);
    await addSession(h, u.id);
    const keyId = `key_${randomUUID().slice(0, 8)}`;
    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: keyId,
      name: 'reset test',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: u.id,
      expiresAt: null,
    });
    const asked = await post('/auth/reset', { email: u.email.toUpperCase() });
    expect(asked.statusCode, asked.body).toBe(202);
    const [mail] = await mailTo(h, u.email);
    expect(mail?.template).toBe('reset_password');
    expect(mail?.body_text).toContain(`${PUBLIC_URL}/console/#/reset?token=`);

    const token = await linkToken(h, u.email, 'reset_password');
    const done = await post('/auth/reset/confirm', { token, password: NEW_PASSWORD });
    expect(done.statusCode, done.body).toBe(204);
    expect(await sessionsOf(h, u.id)).toBe(0);
    expect((await login(u.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(u.email, NEW_PASSWORD)).statusCode).toBe(200);
    const row = await h.db
      .selectFrom('users')
      .select('email_verified_at')
      .where('id', '=', u.id)
      .executeTakeFirstOrThrow();
    expect(row.email_verified_at).not.toBeNull();
    const audit = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', u.id)
      .where('action', '=', 'password_reset')
      .execute();
    expect(audit).toHaveLength(1);
    const key = await h.db
      .selectFrom('api_keys')
      .select('revoked_at')
      .where('id', '=', keyId)
      .executeTakeFirstOrThrow();
    expect(key.revoked_at).toBeNull();
  });

  it('REQ-723: an expired reset link is token_expired', async () => {
    const u = await person(h);
    await post('/auth/reset', { email: u.email });
    const token = await linkToken(h, u.email, 'reset_password');
    await sql`UPDATE account_tokens SET created_at = now() - interval '2 hours',
      expires_at = now() - interval '1 hour' WHERE subject = ${u.id}`.execute(h.db);
    const res = await post('/auth/reset/confirm', { token, password: NEW_PASSWORD });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('token_expired');
  });

  it('REQ-723: a link for an account disabled or readdressed since it was sent is token_invalid', async () => {
    const off = await person(h);
    await post('/auth/reset', { email: off.email });
    const offToken = await linkToken(h, off.email, 'reset_password');
    await h.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', off.id)
      .execute();
    const refused = await post('/auth/reset/confirm', { token: offToken, password: NEW_PASSWORD });
    expect(codeOf(refused.body)).toBe('token_invalid');

    const moved = await person(h);
    await post('/auth/reset', { email: moved.email });
    const movedToken = await linkToken(h, moved.email, 'reset_password');
    await h.db
      .updateTable('users')
      .set({ email: `moved-${moved.email}` })
      .where('id', '=', moved.id)
      .execute();
    const res = await post('/auth/reset/confirm', { token: movedToken, password: NEW_PASSWORD });
    expect(codeOf(res.body)).toBe('token_invalid');
    const row = await h.db
      .selectFrom('users')
      .select('email_verified_at')
      .where('id', '=', moved.id)
      .executeTakeFirstOrThrow();
    expect(row.email_verified_at).toBeNull();
  });

  it('REQ-723: a reset link works once; a second use is token_used', async () => {
    const u = await person(h);
    await post('/auth/reset', { email: u.email });
    const token = await linkToken(h, u.email, 'reset_password');
    expect((await post('/auth/reset/confirm', { token, password: NEW_PASSWORD })).statusCode).toBe(
      204,
    );
    const again = await post('/auth/reset/confirm', { token, password: 'another long passphrase' });
    expect(again.statusCode).toBe(400);
    expect(codeOf(again.body)).toBe('token_used');
  });

  it('REQ-723: a password that fails the rules leaves the link usable', async () => {
    const u = await person(h);
    await post('/auth/reset', { email: u.email });
    const token = await linkToken(h, u.email, 'reset_password');
    const local = u.email.split('@')[0] ?? '';
    const weak = await post('/auth/reset/confirm', { token, password: `${local}-and-more-words` });
    expect(weak.statusCode).toBe(400);
    expect(codeOf(weak.body)).toBe('invalid_request');
    expect((await post('/auth/reset/confirm', { token, password: NEW_PASSWORD })).statusCode).toBe(
      204,
    );
  });

  it('REQ-723: an unknown or disabled address answers 202 the same and queues nothing', async () => {
    const nobody = `${randomUUID().slice(0, 8)}@example.com`;
    const res = await post('/auth/reset', { email: nobody });
    const known = await post('/auth/reset', { email: (await person(h)).email });
    expect(res.statusCode).toBe(202);
    expect({ status: res.statusCode, body: res.body }).toEqual({
      status: known.statusCode,
      body: known.body,
    });
    expect(await mailTo(h, nobody)).toHaveLength(0);
    const off = await person(h, { disabled: true });
    expect((await post('/auth/reset', { email: off.email })).statusCode).toBe(202);
    expect(await mailTo(h, off.email)).toHaveLength(0);
  });

  it('REQ-723: repeat reset requests inside the cooldown queue one email and still answer 202', async () => {
    const u = await person(h);
    expect((await post('/auth/reset', { email: u.email })).statusCode).toBe(202);
    expect((await post('/auth/reset', { email: u.email })).statusCode).toBe(202);
    expect(await mailTo(h, u.email)).toHaveLength(1);
  });

  it('REQ-721: repeat resends inside the cooldown queue one email and still answer 202', async () => {
    const u = await person(h);
    expect((await post('/signup/resend', { email: u.email })).statusCode).toBe(202);
    expect((await post('/signup/resend', { email: u.email })).statusCode).toBe(202);
    expect(await mailTo(h, u.email)).toHaveLength(1);
  });

  it('REQ-723: a made-up reset token is token_invalid', async () => {
    const res = await post('/auth/reset/confirm', {
      token: 'A'.repeat(43),
      password: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('token_invalid');
  });

  it('REQ-721: resend queues a verify link for an unverified address and the link verifies it', async () => {
    const u = await person(h, { password: false });
    expect((await post('/signup/resend', { email: u.email })).statusCode).toBe(202);
    const token = await linkToken(h, u.email, 'verify_email');
    expect((await post('/signup/verify', { token })).statusCode).toBe(204);
    const row = await h.db
      .selectFrom('users')
      .select('email_verified_at')
      .where('id', '=', u.id)
      .executeTakeFirstOrThrow();
    expect(row.email_verified_at).not.toBeNull();
    const audit = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', u.id)
      .where('action', '=', 'email_verified')
      .execute();
    expect(audit).toHaveLength(1);
    const again = await post('/signup/verify', { token });
    expect(codeOf(again.body)).toBe('token_used');
  });

  it('REQ-721: resend for a verified or unknown address answers 202 and queues nothing', async () => {
    const u = await person(h, { verified: true });
    expect((await post('/signup/resend', { email: u.email })).statusCode).toBe(202);
    expect(await mailTo(h, u.email)).toHaveLength(0);
    const nobody = `${randomUUID().slice(0, 8)}@example.com`;
    expect((await post('/signup/resend', { email: nobody })).statusCode).toBe(202);
  });

  it('REQ-721: resend for an account with a password queues a reset link and retires earlier verify links', async () => {
    const u = await person(h, { password: false });
    await post('/signup/resend', { email: u.email });
    const verify = await linkToken(h, u.email, 'verify_email');
    await addPassword(h, u.id);
    expect((await post('/signup/resend', { email: u.email })).statusCode).toBe(202);
    const templates = (await mailTo(h, u.email)).map((m) => m.template).sort();
    expect(templates).toEqual(['reset_password', 'verify_email']);
    const res = await post('/signup/verify', { token: verify });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('token_used');
    const row = await h.db
      .selectFrom('users')
      .select('email_verified_at')
      .where('id', '=', u.id)
      .executeTakeFirstOrThrow();
    expect(row.email_verified_at).toBeNull();
  });

  it('REQ-721: a verify link sent before the email changed does not verify the new address', async () => {
    const u = await person(h, { password: false });
    await post('/signup/resend', { email: u.email });
    const token = await linkToken(h, u.email, 'verify_email');
    await h.db
      .updateTable('users')
      .set({ email: `moved-${u.email}` })
      .where('id', '=', u.id)
      .execute();
    const res = await post('/signup/verify', { token });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('token_invalid');
  });

  it('REQ-721, REQ-723: a reset link is not a verify link, nor the other way round', async () => {
    const u = await person(h);
    await post('/auth/reset', { email: u.email });
    const reset = await linkToken(h, u.email, 'reset_password');
    expect(codeOf((await post('/signup/verify', { token: reset })).body)).toBe('token_invalid');
  });

  it('REQ-217: the link routes refuse a request without the CSRF header', async () => {
    const u = await person(h);
    const res = await post(
      '/auth/reset',
      { email: u.email },
      { 'content-type': 'application/json' },
    );
    expect(res.statusCode).toBe(403);
    expect(await mailTo(h, u.email)).toHaveLength(0);
  });
});

describe('emailed links without multi mode (REQ-721, REQ-723)', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_DEMO_TOKEN: '',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_PUBLIC_URL: PUBLIC_URL,
      },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-720, REQ-723: single mode offers no reset or sign-up, and the link routes answer 404', async () => {
    const opts = await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
    expect(SignInOptions.parse(JSON.parse(opts.body))).toMatchObject({
      tenancy: 'single',
      signup: false,
      password_reset: false,
    });
    const res = await h.app.inject({
      method: 'POST',
      url: '/auth/reset',
      headers: JSON_CSRF,
      payload: JSON.stringify({ email: 'a@example.com' }),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('emailed links in multi mode without a public URL or local passwords (REQ-721, REQ-723)', () => {
  let noUrl: ApiHarness;
  let noLocal: ApiHarness;
  const MULTI = {
    RELAY_PROFILE: 'production',
    RELAY_TENANCY: 'multi',
    RELAY_DEMO_TOKEN: '',
    RELAY_DEMO_TOKEN_DISABLED: 'true',
  };

  beforeAll(async () => {
    setTenancyMode('multi');
    noUrl = await startApi({ env: { ...MULTI, RELAY_LOCAL_LOGIN: 'true' } });
    noLocal = await startApi({ env: { ...MULTI, RELAY_PUBLIC_URL: PUBLIC_URL } });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await Promise.all([noUrl.close(), noLocal.close()]);
  });

  const ask = (h: ApiHarness, url: string) =>
    h.app.inject({
      method: 'POST',
      url,
      headers: JSON_CSRF,
      payload: JSON.stringify({ email: 'a@example.com' }),
    });
  const optionsOf = async (h: ApiHarness) =>
    SignInOptions.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF })).body),
    );

  it('REQ-721, REQ-723: without RELAY_PUBLIC_URL there are no links to send, so both answer 404', async () => {
    expect((await optionsOf(noUrl)).password_reset).toBe(false);
    expect((await ask(noUrl, '/auth/reset')).statusCode).toBe(404);
    expect((await ask(noUrl, '/signup/resend')).statusCode).toBe(404);
  });

  it('REQ-723: without local passwords reset answers 404 while verify links still go', async () => {
    expect(await optionsOf(noLocal)).toMatchObject({ local: false, password_reset: false });
    expect((await ask(noLocal, '/auth/reset')).statusCode).toBe(404);
    expect((await ask(noLocal, '/signup/resend')).statusCode).toBe(202);
  });
});
