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
const ORG = `org_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
const DOMAIN = `${randomUUID().slice(0, 8)}.example.com`;
const hasher = createArgon2Hasher();

const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;
const enforcedEmail = () => `${randomUUID().slice(0, 8)}@${DOMAIN}`;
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

function googleAccount(email: string): string {
  const code = randomUUID();
  accounts.set(code, {
    issuer: GOOGLE_ISSUER,
    subject: randomUUID(),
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

describe('org SSO enforcement on sign-up and reset (REQ-736, REQ-720, REQ-723, D-2204)', () => {
  let h: ApiHarness;

  const setEnforced = (on: boolean) =>
    sql`UPDATE org_sso SET enforced = ${on} WHERE org_id = ${ORG}`.execute(h.db);

  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: {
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
      },
      signInProviders: [fakeGoogle],
    });
    await h.db.insertInto('organizations').values({ id: ORG, name: 'Enforcing org' }).execute();
    await sql`INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek, enforced)
      VALUES (${ORG}, 'https://idp.example.test', 'relay', ${randomBytes(48)}, 'kek-1', true)`.execute(
      h.db,
    );
    await sql`INSERT INTO org_domains (org_id, domain, challenge, verified_at)
      VALUES (${ORG}, ${DOMAIN}, ${'c'.repeat(32)}, now())`.execute(h.db);
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  const signUp = (email: string) =>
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
    });
  const post = (url: string, body: Record<string, unknown>) =>
    h.app.inject({ method: 'POST', url, headers: JSON_CSRF, payload: JSON.stringify(body) });
  const userCount = async (email: string) =>
    (await h.db.selectFrom('users').select('id').where('email', '=', email).execute()).length;
  const resetMail = async (email: string) =>
    h.db
      .selectFrom('email_outbox')
      .select('body_text')
      .where('to_address', '=', email)
      .where('template', '=', 'reset_password')
      .execute();

  async function personWithPassword(email: string): Promise<string> {
    const id = `usr_${randomUUID()}`;
    await h.db.insertInto('users').values({ id, email, email_verified_at: new Date() }).execute();
    await h.db
      .insertInto('user_credentials')
      .values({ user_id: id, password_hash: await hasher.hash(PASSWORD), totp_secret: null })
      .execute();
    return id;
  }

  it('REQ-736, REQ-720: POST /signup refuses an enforced domain with sso_required and creates nothing', async () => {
    const email = enforcedEmail();
    const res = await signUp(email.toUpperCase());
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('sso_required');
    expect(await userCount(email)).toBe(0);
    expect(await resetMail(email)).toEqual([]);
  });

  it('REQ-720: POST /signup still takes an address outside any enforced domain', async () => {
    const res = await signUp(openEmail());
    expect(res.statusCode, res.body).toBe(202);
  });

  it('REQ-736, REQ-720: a Google sign-up for an enforced domain lands on #/signup?error=sso_required with no account', async () => {
    const email = enforcedEmail();
    const start = await h.app.inject({
      method: 'GET',
      url: `/auth/google/start?intent=signup&terms=${TERMS}`,
    });
    expect(start.statusCode, start.body).toBe(302);
    const state = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
    const flow = setCookies(start).find((c) => c.startsWith('__Host-relay_provider='));
    const res = await h.app.inject({
      method: 'GET',
      url: `/auth/google/callback?code=${googleAccount(email)}&state=${state}`,
      headers: { cookie: pair(flow) },
      remoteAddress: freshIp(),
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/#/signup?error=sso_required');
    expect(setCookies(res).some((c) => c.startsWith('__Host-relay_session='))).toBe(false);
    expect(await userCount(email)).toBe(0);
  });

  it('REQ-736, REQ-723: POST /auth/reset for an enforced domain is sso_required and queues no link', async () => {
    const email = enforcedEmail();
    await personWithPassword(email);
    const res = await post('/auth/reset', { email });
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('sso_required');
    expect(await resetMail(email)).toEqual([]);
    const other = openEmail();
    await personWithPassword(other);
    expect((await post('/auth/reset', { email: other })).statusCode).toBe(202);
  });

  it('REQ-736, REQ-723: a reset link sent before enforcement can no longer set a password', async () => {
    const email = enforcedEmail();
    const id = await personWithPassword(email);
    await setEnforced(false);
    try {
      expect((await post('/auth/reset', { email })).statusCode).toBe(202);
    } finally {
      await setEnforced(true);
    }
    const [mail] = await resetMail(email);
    const token = /token=([A-Za-z0-9_-]{43})/.exec(mail?.body_text ?? '')?.[1] ?? '';
    expect(token).not.toBe('');
    const res = await post('/auth/reset/confirm', { token, password: NEW_PASSWORD });
    expect(res.statusCode).toBe(403);
    expect(codeOf(res.body)).toBe('sso_required');
    const cred = await h.db
      .selectFrom('user_credentials')
      .select('password_hash')
      .where('user_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(await hasher.verify(cred.password_hash, PASSWORD)).toBe(true);
  });
});
