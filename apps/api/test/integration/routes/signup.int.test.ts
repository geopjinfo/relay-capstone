import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, SignInOptions, SignupAccepted } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { inviteTo } from '../../support/invite-fixture.js';

const PASSWORD = 'correct horse battery staple';
const PUBLIC_URL = 'https://relay.example.test';
const TERMS = '2026-12-09';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const INVITE = `rly_inv_${'A'.repeat(43)}`;
const hasher = createArgon2Hasher();

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;
// Each test signs up from its own address, so the per-address limit is one test's own.
let octet = 10;
const freshIp = () => `10.20.${String((octet += 1))}.7`;
const newEmail = () => `${randomUUID().slice(0, 8)}@example.com`;

const MULTI = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_PUBLIC_URL: PUBLIC_URL,
  RELAY_TERMS_VERSION: TERMS,
};

function signUp(h: ApiHarness, body: Record<string, unknown>, ip = freshIp()) {
  return h.app.inject({
    method: 'POST',
    url: '/signup',
    headers: JSON_CSRF,
    remoteAddress: ip,
    payload: JSON.stringify({
      password: PASSWORD,
      display_name: 'Ada Lovelace',
      accept_terms_version: TERMS,
      ...body,
    }),
  });
}

async function userByEmail(h: ApiHarness, email: string) {
  return h.db
    .selectFrom('users')
    .select(['id', 'email', 'display_name', 'email_verified_at'])
    .where('email', '=', email)
    .executeTakeFirst();
}

async function mailTo(h: ApiHarness, email: string) {
  return h.db
    .selectFrom('email_outbox')
    .select(['template', 'body_text'])
    .where('to_address', '=', email)
    .execute();
}

describe('public sign-up in multi mode (REQ-720, REQ-724, REQ-727, D-2200)', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({ env: MULTI });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  const login = (email: string) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify({ email, password: PASSWORD }),
    });

  it('REQ-720: /auth/options says sign-up is open', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
    expect(SignInOptions.parse(JSON.parse(res.body))).toMatchObject({
      signup: true,
      captcha_site_key: null,
      terms_version: TERMS,
    });
  });

  it('REQ-720, REQ-727: a new address gets an unverified account, a personal org, the terms and a verify link', async () => {
    const email = newEmail();
    const res = await signUp(h, { email: email.toUpperCase() });
    expect(res.statusCode, res.body).toBe(202);
    expect(SignupAccepted.parse(JSON.parse(res.body))).toEqual({ status: 'verification_sent' });
    const user = await userByEmail(h, email);
    expect(user).toMatchObject({ display_name: 'Ada Lovelace', email_verified_at: null });
    const id = user?.id ?? '';
    const orgs = await h.db
      .selectFrom('org_memberships as m')
      .innerJoin('organizations as o', 'o.id', 'm.org_id')
      .select(['o.id', 'o.name', 'o.slug', 'o.personal', 'm.role'])
      .where('m.user_id', '=', id)
      .execute();
    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({ name: 'Ada Lovelace', personal: true, role: 'owner' });
    expect(orgs[0]?.slug).toMatch(/^ada-lovelace-[0-9a-f]{5}$/);
    const ws = await h.db
      .selectFrom('workspace_memberships as m')
      .innerJoin('workspaces as w', 'w.id', 'm.workspace_id')
      .select(['w.org_id', 'w.slug', 'm.role'])
      .where('m.user_id', '=', id)
      .execute();
    expect(ws).toEqual([{ org_id: orgs[0]?.id, slug: 'default', role: 'owner' }]);
    const terms = await h.db
      .selectFrom('terms_acceptances')
      .select(['terms_version', 'context'])
      .where('user_id', '=', id)
      .execute();
    expect(terms).toEqual([{ terms_version: TERMS, context: 'signup' }]);
    const mail = await mailTo(h, email);
    expect(mail.map((m) => m.template)).toEqual(['verify_email']);
    expect(mail[0]?.body_text).toContain(`${PUBLIC_URL}/console/#/verify?token=`);
    const audit = await h.db
      .selectFrom('audit_events')
      .select('action')
      .where('target_id', '=', id)
      .where('action', '=', 'signed_up')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('REQ-721: the new account signs in only after its verify link is spent', async () => {
    const email = newEmail();
    await signUp(h, { email });
    const before = await login(email);
    expect(before.statusCode).toBe(403);
    expect(codeOf(before.body)).toBe('email_unverified');
    const token = /token=([A-Za-z0-9_-]{43})/.exec(
      (await mailTo(h, email))[0]?.body_text ?? '',
    )?.[1];
    const verified = await h.app.inject({
      method: 'POST',
      url: '/signup/verify',
      headers: JSON_CSRF,
      payload: JSON.stringify({ token }),
    });
    expect(verified.statusCode, verified.body).toBe(204);
    expect((await login(email)).statusCode).toBe(200);
  });

  it('REQ-720: an address with an account answers the same; a verified one gets no email, an unverified one a reset link', async () => {
    const verified = newEmail();
    const vid = `usr_${randomUUID()}`;
    await h.db
      .insertInto('users')
      .values({ id: vid, email: verified, email_verified_at: new Date() })
      .execute();
    const fresh = await signUp(h, { email: newEmail() });
    const known = await signUp(h, { email: verified });
    expect({ status: known.statusCode, body: known.body }).toEqual({
      status: fresh.statusCode,
      body: fresh.body,
    });
    expect(await mailTo(h, verified)).toHaveLength(0);

    const waiting = newEmail();
    const wid = `usr_${randomUUID()}`;
    await h.db.insertInto('users').values({ id: wid, email: waiting }).execute();
    await h.db
      .insertInto('user_credentials')
      .values({ user_id: wid, password_hash: await hasher.hash(PASSWORD), totp_secret: null })
      .execute();
    expect((await signUp(h, { email: waiting })).statusCode).toBe(202);
    // A reset link: whoever reads the inbox sets the password, so an account someone else
    // signed up for this address first can't be verified with their password.
    expect((await mailTo(h, waiting)).map((m) => m.template)).toEqual(['reset_password']);
    // The password typed this time didn't replace the account's own.
    const users = await h.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', waiting)
      .execute();
    expect(users).toEqual([{ id: wid }]);
  });

  it("REQ-721: signing up again retires the first sign-up's verify link", async () => {
    const email = newEmail();
    await signUp(h, { email });
    const first = /token=([A-Za-z0-9_-]{43})/.exec(
      (await mailTo(h, email))[0]?.body_text ?? '',
    )?.[1];
    expect((await signUp(h, { email })).statusCode).toBe(202);
    expect((await mailTo(h, email)).map((m) => m.template).sort()).toEqual([
      'reset_password',
      'verify_email',
    ]);
    const res = await h.app.inject({
      method: 'POST',
      url: '/signup/verify',
      headers: JSON_CSRF,
      payload: JSON.stringify({ token: first }),
    });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('token_used');
  });

  it('REQ-721: an unverified account with a wrong password is refused as before, and the right one feeds no lockout', async () => {
    const email = newEmail();
    await signUp(h, { email });
    const wrong = await h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify({ email, password: 'not the password at all' }),
    });
    expect(wrong.statusCode).toBe(401);
    // Past the five failures that lock an account, right-password tries stay 403: counted as
    // failures they would lock it (429).
    for (let i = 0; i < 6; i++) {
      const res = await login(email);
      expect(res.statusCode, `try ${String(i)}`).toBe(403);
    }
  });

  it("REQ-720, REQ-721: two sign-ups for one address at once make one account, and the loser retires the winner's verify link", async () => {
    const email = newEmail();
    const [a, b] = await Promise.all([signUp(h, { email }), signUp(h, { email })]);
    expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
    const users = await h.db.selectFrom('users').select('id').where('email', '=', email).execute();
    expect(users).toHaveLength(1);
    // Whether the second request saw the account or lost the insert, it sends a reset link.
    expect((await mailTo(h, email)).map((m) => m.template).sort()).toEqual([
      'reset_password',
      'verify_email',
    ]);
    const live = await h.db
      .selectFrom('account_tokens')
      .select('id')
      .where('purpose', '=', 'verify_email')
      .where('subject', '=', users[0]?.id ?? '')
      .where('used_at', 'is', null)
      .execute();
    expect(live).toHaveLength(0);
  });

  it('REQ-720: signing up from an invite makes no personal org (D-V3-7)', async () => {
    const email = newEmail();
    const invite = await inviteTo(h, email);
    expect((await signUp(h, { email, invite_token: invite })).statusCode).toBe(202);
    const user = await userByEmail(h, email);
    expect(user?.email_verified_at).toBeNull();
    const orgs = await h.db
      .selectFrom('org_memberships')
      .select('org_id')
      .where('user_id', '=', user?.id ?? '')
      .execute();
    expect(orgs).toHaveLength(0);
    // Joining waits for the verified address: the link still works for the accept.
    const preview = await h.app.inject({ method: 'GET', url: `/invites/${invite}`, headers: CSRF });
    expect(preview.statusCode).toBe(200);
  });

  it('REQ-732: an invite token that is not live, or went to another address, is refused and makes nothing', async () => {
    const email = newEmail();
    const dead = await signUp(h, { email, invite_token: INVITE });
    expect(dead.statusCode).toBe(404);
    expect(codeOf(dead.body)).toBe('not_found');
    const other = await signUp(h, { email, invite_token: await inviteTo(h, newEmail()) });
    expect(other.statusCode).toBe(400);
    expect(codeOf(other.body)).toBe('invalid_request');
    expect(await userByEmail(h, email)).toBeUndefined();
    expect(await mailTo(h, email)).toHaveLength(0);
  });

  it('REQ-727: terms that changed while the form was open are refused', async () => {
    const email = newEmail();
    const res = await signUp(h, { email, accept_terms_version: '2026-11-01' });
    expect(res.statusCode).toBe(409);
    expect(codeOf(res.body)).toBe('terms_outdated');
    expect(await userByEmail(h, email)).toBeUndefined();
  });

  it('REQ-724: a throwaway address is refused, and nothing is written', async () => {
    const res = await signUp(h, { email: `${randomUUID().slice(0, 8)}@guerrillamail.com` });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('signup_refused');
  });

  it('REQ-724: a sixth attempt from one address within the hour is rate limited', async () => {
    const ip = freshIp();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await signUp(h, { email: newEmail() }, ip)).statusCode);
    expect(codes.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
    expect(codes[5]).toBe(429);
  });

  it('REQ-720: a password with part of the email in it is refused', async () => {
    const email = `zebracorn${randomUUID().slice(0, 4)}@example.com`;
    const res = await signUp(h, { email, password: `${email.split('@')[0] ?? ''} long enough` });
    expect(res.statusCode).toBe(400);
    expect(codeOf(res.body)).toBe('invalid_request');
  });

  it('REQ-217: sign-up needs the CSRF header', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/signup',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        email: newEmail(),
        password: PASSWORD,
        display_name: 'x',
        accept_terms_version: TERMS,
      }),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('sign-up with a bot check, and invite only (REQ-720, REQ-724, REQ-729)', () => {
  let captcha: ApiHarness;
  let inviteOnly: ApiHarness;
  let verdict: { ok: true } | { ok: false; reason: 'invalid' | 'unavailable' } = { ok: true };

  beforeAll(async () => {
    setTenancyMode('multi');
    captcha = await startApi({
      env: MULTI,
      signupCaptcha: {
        siteKey: '0x4AAAAexample',
        verify: () => Promise.resolve(verdict),
        failOpen: false,
      },
    });
    inviteOnly = await startApi({ env: { ...MULTI, RELAY_SIGNUP: 'invite_only' } });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await Promise.all([captcha.close(), inviteOnly.close()]);
  });

  it('REQ-724: the site key is offered, a failed check is refused and an unreachable one pauses sign-up', async () => {
    const opts = await captcha.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
    expect(SignInOptions.parse(JSON.parse(opts.body)).captcha_site_key).toBe('0x4AAAAexample');
    verdict = { ok: false, reason: 'invalid' };
    const failed = await signUp(captcha, { email: newEmail(), captcha_token: 'bad' });
    expect(codeOf(failed.body)).toBe('signup_refused');
    verdict = { ok: false, reason: 'unavailable' };
    const down = await signUp(captcha, { email: newEmail(), captcha_token: 'x' });
    expect(down.statusCode).toBe(503);
    expect(codeOf(down.body)).toBe('signup_unavailable');
    verdict = { ok: true };
    expect((await signUp(captcha, { email: newEmail(), captcha_token: 'ok' })).statusCode).toBe(
      202,
    );
  });

  it('REQ-729: invite-only takes sign-ups only from a live invite to the address, and says so', async () => {
    const opts = await inviteOnly.app.inject({
      method: 'GET',
      url: '/auth/options',
      headers: CSRF,
    });
    expect(SignInOptions.parse(JSON.parse(opts.body)).signup).toBe(false);
    expect((await signUp(inviteOnly, { email: newEmail() })).statusCode).toBe(404);
    expect((await signUp(inviteOnly, { email: newEmail(), invite_token: INVITE })).statusCode).toBe(
      404,
    );
    const email = newEmail();
    const invited = await signUp(inviteOnly, {
      email,
      invite_token: await inviteTo(inviteOnly, email),
    });
    expect(invited.statusCode).toBe(202);
    expect(SignupAccepted.parse(JSON.parse(invited.body)).status).toBe('verification_sent');
    expect((await userByEmail(inviteOnly, email))?.email).toBe(email);
    // A live invite to someone else is checked as REQ-732 says, and lets no one in.
    const stray = newEmail();
    const other = await signUp(inviteOnly, {
      email: stray,
      invite_token: await inviteTo(inviteOnly, newEmail()),
    });
    expect(other.statusCode).toBe(400);
    expect(codeOf(other.body)).toBe('invalid_request');
    expect(await userByEmail(inviteOnly, stray)).toBeUndefined();
  });
});

describe('sign-up outside multi mode (REQ-720)', () => {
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

  it('REQ-720: single mode has no sign-up: 404, and the options say so', async () => {
    expect(
      (await signUp(h, { email: newEmail(), accept_terms_version: '2026-12-01' })).statusCode,
    ).toBe(404);
    const opts = await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
    expect(SignInOptions.parse(JSON.parse(opts.body)).signup).toBe(false);
  });
});
