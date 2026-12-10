import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { OidcRejectedError } from '../../../src/lib/oidc-client.js';
import {
  GOOGLE_ISSUER,
  type ProviderAccount,
  type SignInProviderClient,
} from '../../../src/lib/sign-in-providers.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-736 with REQ-720/REQ-723 (D-2204): an org that enforces its own provider keeps password
// sign-up, provider sign-up and password reset away from its verified domain.
const TERMS = '2026-12-09';
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a different long passphrase';
const CSRF = { 'x-relay-csrf': '1' };
const JSON_CSRF = { ...CSRF, 'content-type': 'application/json' };
const hasher = createArgon2Hasher();

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;
const openEmail = () => `${randomUUID().slice(0, 8)}@example.com`;
let network = 0;
const freshIp = () => `10.${String(Math.floor((network += 1) / 250))}.${String(network % 250)}.9`;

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

const GITHUB_ISSUER = 'https://github.com';
const fakeGithub: SignInProviderClient = { ...fakeGoogle, name: 'github', issuer: GITHUB_ISSUER };

function providerAccount(email: string, issuer = GOOGLE_ISSUER, subject = randomUUID()): string {
  const code = randomUUID();
  accounts.set(code, {
    issuer,
    subject,
    verifiedEmail: email,
    emailLinkable: true,
    name: 'Ada Lovelace',
  });
  return code;
}

const setCookies = (res: { headers: Record<string, unknown> }): string[] => {
  const raw = res.headers['set-cookie'];
  if (Array.isArray(raw)) return raw.map(String);
  return typeof raw === 'string' ? [raw] : [];
};
const pair = (line: string | undefined): string => line?.split(';')[0] ?? '';

const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_ORG_SSO: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
  RELAY_TERMS_VERSION: TERMS,
  RELAY_PUBLIC_URL: 'https://relay.example.test',
};

/** An org enforcing SSO on a fresh verified domain, written as the owner; returns the domain. */
async function enforcingOrg(h: ApiHarness): Promise<{ org: string; domain: string }> {
  const org = `org_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const domain = `${randomUUID().slice(0, 8)}.example.com`;
  await h.db.insertInto('organizations').values({ id: org, name: 'Enforcing org' }).execute();
  await sql`INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek, enforced)
    VALUES (${org}, 'https://idp.example.test', 'relay', ${randomBytes(48)}, 'kek-1', true)`.execute(
    h.db,
  );
  await sql`INSERT INTO org_domains (org_id, domain, challenge, verified_at)
    VALUES (${org}, ${domain}, ${'c'.repeat(32)}, now())`.execute(h.db);
  return { org, domain };
}

function routes(h: ApiHarness) {
  const post = (url: string, body: Record<string, unknown>) =>
    h.app.inject({ method: 'POST', url, headers: JSON_CSRF, payload: JSON.stringify(body) });
  return {
    post,
    signUp: (email: string) =>
      h.app.inject({
        method: 'POST',
        url: '/signup',
        headers: JSON_CSRF,
        remoteAddress: freshIp(),
        payload: JSON.stringify({
          email,
          password: PASSWORD,
          display_name: 'Ada Lovelace',
          accept_terms_version: TERMS,
        }),
      }),
    userCount: async (email: string) =>
      (await h.db.selectFrom('users').select('id').where('email', '=', email).execute()).length,
    resetToken: async (email: string) => {
      const rows = await h.db
        .selectFrom('email_outbox')
        .select('body_text')
        .where('to_address', '=', email)
        .where('template', '=', 'reset_password')
        .orderBy('created_at', 'desc')
        .execute();
      return /token=([A-Za-z0-9_-]{43})/.exec(rows[0]?.body_text ?? '')?.[1] ?? null;
    },
    async person(email: string, password = true): Promise<string> {
      const id = `usr_${randomUUID()}`;
      await h.db.insertInto('users').values({ id, email, email_verified_at: new Date() }).execute();
      if (password) {
        await h.db
          .insertInto('user_credentials')
          .values({ user_id: id, password_hash: await hasher.hash(PASSWORD), totp_secret: null })
          .execute();
      }
      return id;
    },
    /** Starts a flow at `provider` with `query`, then follows its callback for `code`. */
    async viaProvider(provider: 'google' | 'github', code: string, query: string) {
      const start = await h.app.inject({ method: 'GET', url: `/auth/${provider}/start?${query}` });
      expect(start.statusCode, start.body).toBe(302);
      const state = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
      const flow = setCookies(start).find((c) => c.startsWith('__Host-relay_provider='));
      return h.app.inject({
        method: 'GET',
        url: `/auth/${provider}/callback?code=${code}&state=${state}`,
        headers: { cookie: pair(flow) },
        remoteAddress: freshIp(),
      });
    },
  };
}
const hasSession = (res: { headers: Record<string, unknown> }) =>
  setCookies(res).some((c) => c.startsWith('__Host-relay_session='));

describe('org SSO enforcement on sign-up and reset (REQ-736, REQ-720, REQ-722, REQ-723, D-2204)', () => {
  let h: ApiHarness;
  let r: ReturnType<typeof routes>;
  let org: string;
  let domain: string;
  const enforcedEmail = () => `${randomUUID().slice(0, 8)}@${domain}`;
  const setEnforced = (on: boolean) =>
    sql`UPDATE org_sso SET enforced = ${on} WHERE org_id = ${org}`.execute(h.db);

  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({ env: ENV, signInProviders: [fakeGoogle, fakeGithub] });
    r = routes(h);
    ({ org, domain } = await enforcingOrg(h));
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it('REQ-736, REQ-720: POST /signup refuses an enforced domain with sso_required and creates nothing', async () => {
    const email = enforcedEmail();
    const res = await r.signUp(email.toUpperCase());
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('sso_required');
    expect(await r.userCount(email)).toBe(0);
    const orgs = await h.db
      .selectFrom('organizations')
      .select('id')
      .where('name', '=', 'Ada Lovelace')
      .execute();
    expect(orgs).toEqual([]);
  });

  it('REQ-720: POST /signup still takes an address outside any enforced domain', async () => {
    const res = await r.signUp(openEmail());
    expect(res.statusCode, res.body).toBe(202);
  });

  it.each(['google', 'github'] as const)(
    'REQ-736, REQ-722, REQ-720: a %s sign-up for an enforced domain, in any case, lands on #/signup?error=sso_required with no account',
    async (provider) => {
      const email = enforcedEmail();
      const issuer = provider === 'google' ? GOOGLE_ISSUER : GITHUB_ISSUER;
      const res = await r.viaProvider(
        provider,
        providerAccount(email.toUpperCase(), issuer),
        `intent=signup&terms=${TERMS}`,
      );
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/console/#/signup?error=sso_required');
      expect(hasSession(res)).toBe(false);
      expect(await r.userCount(email)).toBe(0);
    },
  );

  it('REQ-736, REQ-722: provider sign-in does not link an enforced-domain account by email', async () => {
    const email = enforcedEmail();
    const id = await r.person(email);
    const res = await r.viaProvider('google', providerAccount(email), '');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/#/sign-in?error=sso_required');
    expect(hasSession(res)).toBe(false);
    const links = await h.db
      .selectFrom('user_identities')
      .select('subject')
      .where('user_id', '=', id)
      .execute();
    expect(links).toEqual([]);
  });

  it('REQ-722: an existing provider link keeps signing in under enforcement', async () => {
    const email = enforcedEmail();
    const id = await r.person(email, false);
    const subject = randomUUID();
    await h.db
      .insertInto('user_identities')
      .values({ user_id: id, issuer: GOOGLE_ISSUER, subject, email })
      .execute();
    const res = await r.viaProvider('google', providerAccount(email, GOOGLE_ISSUER, subject), '');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/');
    expect(hasSession(res)).toBe(true);
  });

  it('REQ-736, REQ-723: POST /auth/reset for an enforced domain is sso_required and queues no link', async () => {
    const email = enforcedEmail();
    await r.person(email);
    const res = await r.post('/auth/reset', { email });
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('sso_required');
    expect(await r.resetToken(email)).toBeNull();
    const other = openEmail();
    await r.person(other);
    expect((await r.post('/auth/reset', { email: other })).statusCode).toBe(202);
  });

  it('REQ-736, REQ-723: a reset link sent before enforcement sets no password, and stays usable if enforcement ends', async () => {
    const email = enforcedEmail();
    const id = await r.person(email);
    await setEnforced(false);
    try {
      expect((await r.post('/auth/reset', { email })).statusCode).toBe(202);
      const token = await r.resetToken(email);
      expect(token).not.toBeNull();
      await setEnforced(true);
      const res = await r.post('/auth/reset/confirm', { token, password: NEW_PASSWORD });
      expect(res.statusCode).toBe(403);
      expect(codeOf(res.body)).toBe('sso_required');
      const cred = await h.db
        .selectFrom('user_credentials')
        .select('password_hash')
        .where('user_id', '=', id)
        .executeTakeFirstOrThrow();
      expect(await hasher.verify(cred.password_hash, PASSWORD)).toBe(true);
      // The refusal rolled back the spend: the same link works once the org stops enforcing.
      await setEnforced(false);
      const again = await r.post('/auth/reset/confirm', { token, password: NEW_PASSWORD });
      expect(again.statusCode, again.body).toBe(204);
    } finally {
      await setEnforced(true);
    }
  });
});

describe('org SSO enforcement needs the org sign-in wired (REQ-736, D-2204)', () => {
  let h: ApiHarness;
  let r: ReturnType<typeof routes>;
  let domain: string;

  beforeAll(async () => {
    setTenancyMode('multi');
    const env: Record<string, string> = { ...ENV, RELAY_ORG_SSO: 'false' };
    h = await startApi({ env, signInProviders: [fakeGoogle] });
    r = routes(h);
    ({ domain } = await enforcingOrg(h));
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it('REQ-736: without RELAY_ORG_SSO an enforced row refuses no sign-up and no reset', async () => {
    const email = `${randomUUID().slice(0, 8)}@${domain}`;
    expect((await r.signUp(email)).statusCode).toBe(202);
    const other = `${randomUUID().slice(0, 8)}@${domain}`;
    await r.person(other);
    expect((await r.post('/auth/reset', { email: other })).statusCode).toBe(202);
    const token = await r.resetToken(other);
    const done = await r.post('/auth/reset/confirm', { token, password: NEW_PASSWORD });
    expect(done.statusCode, done.body).toBe(204);
    const google = await r.viaProvider(
      'google',
      providerAccount(`${randomUUID().slice(0, 8)}@${domain}`),
      `intent=signup&terms=${TERMS}`,
    );
    expect(google.headers.location).toBe('/console/');
  });
});
