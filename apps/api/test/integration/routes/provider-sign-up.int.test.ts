import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Account, SignInOptions } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { OidcRejectedError } from '../../../src/lib/oidc-client.js';
import {
  GOOGLE_ISSUER,
  type ProviderAccount,
  type SignInProviderClient,
} from '../../../src/lib/sign-in-providers.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { inviteTo } from '../../support/invite-fixture.js';

const TERMS = '2026-12-09';
const CSRF = { 'x-relay-csrf': '1' };
const hasher = createArgon2Hasher();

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

const newEmail = () => `${randomUUID().slice(0, 8)}@example.com`;
function googleAccount(email: string, emailLinkable = true, subject = randomUUID()): string {
  const code = randomUUID();
  accounts.set(code, {
    issuer: GOOGLE_ISSUER,
    subject,
    verifiedEmail: email,
    emailLinkable,
    name: 'Ada Lovelace',
  });
  return code;
}

function setCookies(res: {
  headers: Record<string, string | string[] | number | undefined>;
}): string[] {
  const raw = res.headers['set-cookie'];
  if (Array.isArray(raw)) return raw;
  return typeof raw === 'string' ? [raw] : [];
}
const pair = (line: string | undefined): string => line?.split(';')[0] ?? '';
const named = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`));

async function harness(env: Record<string, string> = {}): Promise<ApiHarness> {
  return startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_DEMO_TOKEN: '',
      RELAY_DEMO_TOKEN_DISABLED: 'true',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_TERMS_VERSION: TERMS,
      RELAY_PUBLIC_URL: 'https://relay.example.test',
      ...env,
    },
    signInProviders: [fakeGoogle],
  });
}

// Each test signs up from its own /24, so the REQ-724 network limit counts one test at a time.
let network = 0;
const freshIp = () => `10.${String(Math.floor((network += 1) / 250))}.${String(network % 250)}.7`;

/** Starts a flow with `query` and follows the callback with `code` from `ip`. */
async function viaGoogle(
  h: ApiHarness,
  code: string,
  query: Record<string, string>,
  ip = freshIp(),
) {
  const start = await h.app.inject({
    method: 'GET',
    url: `/auth/google/start?${new URLSearchParams(query).toString()}`,
  });
  expect(start.statusCode, start.body).toBe(302);
  const state = new URL(String(start.headers.location)).searchParams.get('state') ?? '';
  return h.app.inject({
    method: 'GET',
    url: `/auth/google/callback?code=${code}&state=${state}`,
    headers: { cookie: pair(named(setCookies(start), '__Host-relay_provider')) },
    remoteAddress: ip,
  });
}

describe('sign-up with Google or GitHub in multi mode (REQ-720, REQ-722, REQ-727, D-2202)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await harness();
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  const signUp = (code: string, extra: Record<string, string> = {}, ip?: string) =>
    viaGoogle(h, code, { intent: 'signup', terms: TERMS, ...extra }, ip);

  it('REQ-720: /auth/options offers sign-up when a provider is set up', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
    const options = SignInOptions.parse(JSON.parse(res.body));
    expect(options.signup).toBe(true);
    expect(options.providers).toEqual(['google']);
  });

  it('REQ-720, REQ-722, REQ-727: a new address gets a verified account with no password, a personal org, the terms and a session', async () => {
    const email = newEmail();
    const res = await signUp(googleAccount(email));
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/');
    const session = pair(named(setCookies(res), '__Host-relay_session'));
    expect(session).not.toBe('');
    const me = await h.app.inject({ method: 'GET', url: '/account', headers: { cookie: session } });
    const account = Account.parse(JSON.parse(me.body));
    expect(account).toMatchObject({ email, email_verified: true, has_password: false });
    expect(account.identities).toMatchObject([{ provider: 'google', email }]);
    const row = await h.db
      .selectFrom('users as u')
      .innerJoin('org_memberships as m', 'm.user_id', 'u.id')
      .innerJoin('organizations as o', 'o.id', 'm.org_id')
      .innerJoin('terms_acceptances as t', 't.user_id', 'u.id')
      .select(['u.display_name', 'o.personal', 'o.name', 'm.role', 't.terms_version', 't.context'])
      .where('u.email', '=', email)
      .execute();
    expect(row).toEqual([
      {
        display_name: 'Ada Lovelace',
        personal: true,
        name: 'Ada Lovelace',
        role: 'owner',
        terms_version: TERMS,
        context: 'signup',
      },
    ]);
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_id', '=', account.id)
      .where('action', '=', 'signed_up')
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.summary).toMatchObject({ provider: 'google', from_invite: false });
  });

  it('REQ-720: the second time it is a plain sign-in, from either page', async () => {
    const email = newEmail();
    const code = googleAccount(email);
    expect((await signUp(code)).headers.location).toBe('/console/');
    expect((await signUp(code)).headers.location).toBe('/console/');
    expect((await viaGoogle(h, code, {})).headers.location).toBe('/console/');
    const users = await h.db.selectFrom('users').select('id').where('email', '=', email).execute();
    expect(users).toHaveLength(1);
  });

  it('REQ-720: from the sign-in page an unknown address is still no_account', async () => {
    const email = newEmail();
    const res = await viaGoogle(h, googleAccount(email), {});
    expect(res.headers.location).toBe('/console/#/sign-in?error=no_account');
    const users = await h.db.selectFrom('users').select('id').where('email', '=', email).execute();
    expect(users).toHaveLength(0);
  });

  it('REQ-727: no terms, or terms that changed, make no account', async () => {
    const email = newEmail();
    const missing = await viaGoogle(h, googleAccount(email), { intent: 'signup' });
    expect(missing.headers.location).toBe('/console/#/signup?error=terms_outdated');
    const stale = await signUp(googleAccount(email), { terms: '2026-11-01' });
    expect(stale.headers.location).toBe('/console/#/signup?error=terms_outdated');
    const users = await h.db.selectFrom('users').select('id').where('email', '=', email).execute();
    expect(users).toHaveLength(0);
  });

  it('REQ-720, REQ-724: a provider that does not vouch for the address today, or a throwaway one, is refused', async () => {
    const email = newEmail();
    const res = await signUp(googleAccount(email, false));
    expect(res.headers.location).toBe('/console/#/signup?error=signup_refused');
    const throwaway = `${randomUUID().slice(0, 8)}@mailinator.com`;
    const disposable = await signUp(googleAccount(throwaway));
    expect(disposable.headers.location).toBe('/console/#/signup?error=signup_refused');
    const users = await h.db
      .selectFrom('users')
      .select('id')
      .where('email', 'in', [email, throwaway])
      .execute();
    expect(users).toHaveLength(0);
  });

  it('REQ-720: an existing account keeps the sign-in rules: an unverified one is not taken over', async () => {
    const email = newEmail();
    const id = `usr_${randomUUID()}`;
    await h.db.insertInto('users').values({ id, email }).execute();
    await h.db
      .insertInto('user_credentials')
      .values({
        user_id: id,
        password_hash: await hasher.hash('correct horse battery staple'),
        totp_secret: null,
      })
      .execute();
    const res = await signUp(googleAccount(email));
    expect(res.headers.location).toBe('/console/#/signup?error=link_required');
    const links = await h.db
      .selectFrom('user_identities')
      .select('subject')
      .where('user_id', '=', id)
      .execute();
    expect(links).toHaveLength(0);
  });

  it('REQ-724: a sixth sign-up from one address within the hour is refused, refusals counted, email sign-ups too', async () => {
    const ip = freshIp();
    // A refused attempt counts as well: stale terms, then four that create accounts.
    expect((await signUp(googleAccount(newEmail()), { terms: 'old' }, ip)).headers.location).toBe(
      '/console/#/signup?error=terms_outdated',
    );
    for (let i = 0; i < 3; i++) {
      expect((await signUp(googleAccount(newEmail()), {}, ip)).headers.location).toBe('/console/');
    }
    const byEmail = await h.app.inject({
      method: 'POST',
      url: '/signup',
      headers: { ...CSRF, 'content-type': 'application/json' },
      remoteAddress: ip,
      payload: JSON.stringify({
        email: newEmail(),
        password: 'violet kettle lantern meadow',
        display_name: 'Grace',
        accept_terms_version: TERMS,
      }),
    });
    expect(byEmail.statusCode, byEmail.body).toBe(202);
    const email = newEmail();
    const sixth = await signUp(googleAccount(email), {}, ip);
    expect(sixth.headers.location).toBe('/console/#/signup?error=signup_refused');
    const users = await h.db.selectFrom('users').select('id').where('email', '=', email).execute();
    expect(users).toHaveLength(0);
  });

  it('REQ-720: two sign-ups for one address at once make one account', async () => {
    const email = newEmail();
    const [a, b] = await Promise.all([signUp(googleAccount(email)), signUp(googleAccount(email))]);
    const places = [a.headers.location, b.headers.location];
    expect(places).toContain('/console/');
    for (const place of places) {
      expect([
        '/console/',
        '/console/#/signup?error=sso_failed',
        '/console/#/signup?error=identity_taken',
      ]).toContain(place);
    }
    const users = await h.db.selectFrom('users').select('id').where('email', '=', email).execute();
    expect(users).toHaveLength(1);
  });

  it('REQ-720: a long provider name is cut to the display-name limit', async () => {
    const email = newEmail();
    const code = googleAccount(email);
    const base = accounts.get(code);
    if (base !== undefined) accounts.set(code, { ...base, name: 'A'.repeat(300) });
    expect((await signUp(code)).headers.location).toBe('/console/');
    const row = await h.db
      .selectFrom('users')
      .select('display_name')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    expect(row.display_name).toHaveLength(120);
  });

  it('REQ-720: from an invite there is no personal org and the invite is carried on', async () => {
    const email = newEmail();
    const invite = await inviteTo(h, email);
    const res = await signUp(googleAccount(email), { invite });
    expect(res.headers.location).toBe(`/console/#/invite/${invite}`);
    const orgs = await h.db
      .selectFrom('users as u')
      .innerJoin('org_memberships as m', 'm.user_id', 'u.id')
      .select('m.org_id')
      .where('u.email', '=', email)
      .execute();
    expect(orgs).toHaveLength(0);
    // The provider vouched for the address, so the new session can accept at once (REQ-732).
    const session = pair(named(setCookies(res), '__Host-relay_session'));
    const accept = await h.app.inject({
      method: 'POST',
      url: `/invites/${invite}/accept`,
      headers: { cookie: session, ...CSRF },
    });
    expect(accept.statusCode, accept.body).toBe(204);
    const joined = await h.db
      .selectFrom('users as u')
      .innerJoin('org_memberships as m', 'm.user_id', 'u.id')
      .innerJoin('organizations as o', 'o.id', 'm.org_id')
      .select(['o.name', 'm.role'])
      .where('u.email', '=', email)
      .execute();
    expect(joined).toEqual([{ name: 'Invited Co', role: 'member' }]);
  });

  it('REQ-732: an invite that is not live, or went to another address, makes no account', async () => {
    const dead = `rly_inv_${'b'.repeat(43)}`;
    const email = newEmail();
    const gone = await signUp(googleAccount(email), { invite: dead });
    expect(gone.headers.location).toBe(`/console/#/signup?error=signup_refused&invite=${dead}`);
    const elsewhere = await inviteTo(h, newEmail());
    const other = await signUp(googleAccount(email), { invite: elsewhere });
    expect(other.headers.location).toBe(
      `/console/#/signup?error=signup_refused&invite=${elsewhere}`,
    );
    const user = await h.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();
    expect(user).toBeUndefined();
  });
});

describe('provider sign-up when sign-up is invite-only (REQ-720, REQ-722, D-2202)', () => {
  it('REQ-720, REQ-722: invite-only makes no account and says sign-up is closed', async () => {
    setTenancyMode('multi');
    const h = await harness({ RELAY_SIGNUP: 'invite_only' });
    try {
      const email = newEmail();
      const res = await viaGoogle(h, googleAccount(email), { intent: 'signup', terms: TERMS });
      expect(res.headers.location).toBe('/console/#/signup?error=no_account');
      const opts = await h.app.inject({ method: 'GET', url: '/auth/options', headers: CSRF });
      expect(SignInOptions.parse(JSON.parse(opts.body)).signup).toBe(false);
      // A live invite to the address is the one way in (REQ-729, REQ-732).
      const invited = newEmail();
      const invite = await inviteTo(h, invited);
      const joined = await viaGoogle(h, googleAccount(invited), {
        intent: 'signup',
        terms: TERMS,
        invite,
      });
      expect(joined.headers.location).toBe(`/console/#/invite/${invite}`);
    } finally {
      setTenancyMode('single');
      await h.close();
    }
  });
});
