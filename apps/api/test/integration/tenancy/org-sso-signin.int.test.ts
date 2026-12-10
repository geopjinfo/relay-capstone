import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrgDomain, SwitcherOrg } from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { allowKey, createGuardedFetch, createSsrfGuardedAgent } from '@relay/clients';
import { createOrgProviderFactory } from '../../../src/lib/org-sso-providers.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { startMockIdp, type MockAccount, type MockIdp } from '../../support/mock-oidc.js';

// REQ-736 part two: signing in through an org's own provider on a multi-mode api, as relay_api.
const PUBLIC_URL = 'https://relay.test';
const REDIRECT = `${PUBLIC_URL}/auth/sso/callback`;
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_ORG_SSO: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
  RELAY_PUBLIC_URL: PUBLIC_URL,
};
const SSO_FLOW =
  /^__Host-relay_sso=org_[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/;

let idp: MockIdp;
let owner: ApiHarness;
let h: ApiHarness;
let orgId: string;
let defaultWs: string;
let ownerHeaders: Record<string, string>;
const published = new Map<string, string[]>();
let seq = 0;
const logLines: string[] = [];

async function sessionFor(id: string): Promise<Record<string, string>> {
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  return { cookie: sessionCookie(minted.token, 60).split(';')[0] ?? '', 'x-relay-csrf': '1' };
}

const setCookies = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];

async function signIn(email: string, account: Partial<MockAccount> = {}) {
  const start = await h.app.inject({
    method: 'GET',
    url: `/auth/sso/start?email=${encodeURIComponent(email)}`,
  });
  expect(start.statusCode, start.body).toBe(302);
  const [flow] = setCookies(start.headers['set-cookie']);
  const location = String(start.headers.location);
  if (!location.startsWith(idp.issuer)) return { start, location, callback: null };
  expect(flow).toMatch(SSO_FLOW);
  seq += 1;
  const query = idp.authorize(location, {
    sub: `sub-${String(seq)}`,
    email,
    email_verified: true,
    ...account,
  });
  const callback = await h.app.inject({
    method: 'GET',
    url: `/auth/sso/callback?${query}`,
    headers: { cookie: flow?.split(';')[0] ?? '' },
  });
  return { start, location, callback };
}

async function membership(email: string) {
  const user = await owner.db
    .selectFrom('users')
    .select(['id', 'last_workspace_id'])
    .where('email', '=', email)
    .executeTakeFirst();
  if (user === undefined) return null;
  const org = await owner.db
    .selectFrom('org_memberships')
    .select('role')
    .where('user_id', '=', user.id)
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const ws = await owner.db
    .selectFrom('workspace_memberships')
    .select('role')
    .where('user_id', '=', user.id)
    .where('workspace_id', '=', defaultWs)
    .executeTakeFirst();
  return {
    id: user.id,
    org: org?.role ?? null,
    ws: ws?.role ?? null,
    last: user.last_workspace_id,
  };
}

beforeAll(async () => {
  setTenancyMode('multi');
  idp = await startMockIdp({ redirectUri: REDIRECT });
  owner = await startApi({ env: ENV });
  const mock = new URL(idp.issuer);
  const factory = createOrgProviderFactory({
    redirectUrl: new URL(REDIRECT),
    timeoutMs: 5_000,
    allowInsecure: true,
    fetch: createGuardedFetch({
      dispatcher: createSsrfGuardedAgent({
        allow: [allowKey(mock.hostname, mock.port, mock.protocol)],
      }),
      timeoutMs: 5_000,
      maxBytes: 1_000_000,
    }),
  });
  const ana = `usr_${randomUUID()}`;
  await owner.db.insertInto('users').values({ id: ana, email: 'ana@founders.test' }).execute();
  ownerHeaders = await sessionFor(ana);
  const login = `relay_ssi_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    logger: pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    orgSsoDns: { txt: (name) => Promise.resolve(published.get(name) ?? []) },
    // The production factory and guarded fetch, with the guard allowing only the loopback mock;
    // the org stores an https issuer, so the mock's own stands in for it.
    orgSsoProviders: (settings) => factory({ ...settings, issuer: idp.issuer }),
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
  });
  const send = (method: 'POST' | 'PUT', path: string, body?: unknown) =>
    h.app.inject({
      method,
      url: path,
      headers: {
        ...ownerHeaders,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const created = await send('POST', '/orgs', { name: 'Acme', slug: 'acme-sso' });
  expect(created.statusCode, created.body).toBe(201);
  const org = SwitcherOrg.parse(JSON.parse(created.body));
  orgId = org.id;
  defaultWs = org.workspaces[0]?.id ?? '';
  const put = await send('PUT', '/orgs/acme-sso/sso', {
    issuer: 'https://idp.acme.test',
    client_id: idp.clientId,
    client_secret: idp.clientSecret,
    join_role: 'editor',
  });
  expect(put.statusCode, put.body).toBe(200);
  const claim = await send('POST', '/orgs/acme-sso/sso/domains', { domain: 'acme.test' });
  const domain = OrgDomain.parse(JSON.parse(claim.body));
  published.set(domain.txt_name, [domain.txt_value]);
  expect((await send('POST', '/orgs/acme-sso/sso/domains/acme.test/verify')).statusCode).toBe(200);
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
  await idp.close();
});

describe('sign-in through an org provider (REQ-736 part two)', () => {
  it('REQ-736: a new email in a verified domain is created, joins the org with the join role and is signed in', async () => {
    const { callback } = await signIn('New.Person@Acme.test');
    expect(callback?.statusCode).toBe(302);
    expect(callback?.headers.location).toBe('/console/');
    const cookies = setCookies(callback?.headers['set-cookie']);
    expect(cookies.some((c) => c.startsWith('__Host-relay_session='))).toBe(true);
    expect(cookies).toContain(
      '__Host-relay_sso=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
    expect(await membership('New.Person@Acme.test')).toMatchObject({
      org: 'member',
      ws: 'editor',
      last: defaultWs,
    });
    // The same provider account signs in again without a second user.
    seq -= 1;
    const again = await signIn('new.person@acme.test');
    expect(again.callback?.headers.location).toBe('/console/');
    const count = await owner.db
      .selectFrom('users')
      .select(owner.db.fn.countAll<string>().as('n'))
      .where('email', 'ilike', 'new.person@acme.test')
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(1);
    // The callback's one-time code never reaches a log line.
    expect(logLines.some((l) => l.includes('/auth/sso/callback'))).toBe(true);
    expect(logLines.filter((l) => l.includes('code='))).toEqual([]);
  });

  it('REQ-736: an existing user without Relay two-step is linked by email and joins', async () => {
    const id = `usr_${randomUUID()}`;
    await owner.db.insertInto('users').values({ id, email: 'old@acme.test' }).execute();
    const { callback } = await signIn('old@acme.test');
    expect(callback?.headers.location).toBe('/console/');
    expect(await membership('old@acme.test')).toMatchObject({ id, org: 'member', ws: 'editor' });
    const identity = await owner.db
      .selectFrom('user_identities')
      .select('user_id')
      .where('user_id', '=', id)
      .executeTakeFirst();
    expect(identity?.user_id).toBe(id);
  });

  it('REQ-736: an unknown domain, an unverified email, one factor, a local password or a disabled user are refused', async () => {
    const none = await signIn('a@elsewhere.test');
    expect(none.location).toBe('/console/#/sign-in?error=sso_not_configured');
    const unverified = await signIn('b@acme.test', { email_verified: false });
    expect(unverified.callback?.headers.location).toBe('/console/#/sign-in?error=no_account');
    const oneFactor = await signIn('c@acme.test', { amr: ['pwd'] });
    expect(oneFactor.callback?.headers.location).toBe('/console/#/sign-in?error=mfa_required');
    const id = `usr_${randomUUID()}`;
    await owner.db.insertInto('users').values({ id, email: 'guarded@acme.test' }).execute();
    await owner.db
      .insertInto('user_credentials')
      .values({ user_id: id, password_hash: '$argon2id$v=19$x', totp_secret: Buffer.alloc(20, 1) })
      .execute();
    const guarded = await signIn('guarded@acme.test');
    expect(guarded.callback?.headers.location).toBe('/console/#/sign-in?error=no_account');
    expect((await membership('guarded@acme.test'))?.org).toBeNull();
    const off = `usr_${randomUUID()}`;
    await owner.db
      .insertInto('users')
      .values({ id: off, email: 'off@acme.test', disabled_at: new Date() })
      .execute();
    const disabled = await signIn('off@acme.test');
    expect(disabled.callback?.headers.location).toBe('/console/#/sign-in?error=no_account');
    expect((await membership('off@acme.test'))?.org).toBeNull();
    for (const email of ['b@acme.test', 'c@acme.test']) expect(await membership(email)).toBeNull();
  });

  it('REQ-736: the provider may not vouch for an email outside the org’s verified domains', async () => {
    const start = await h.app.inject({ method: 'GET', url: '/auth/sso/start?email=x@acme.test' });
    const flow = setCookies(start.headers['set-cookie'])[0]?.split(';')[0] ?? '';
    const query = idp.authorize(String(start.headers.location), {
      sub: 'sub-outsider',
      email: 'someone@founders.test',
      email_verified: true,
    });
    const callback = await h.app.inject({
      method: 'GET',
      url: `/auth/sso/callback?${query}`,
      headers: { cookie: flow },
    });
    expect(callback.headers.location).toBe('/console/#/sign-in?error=no_account');
    expect(await membership('someone@founders.test')).toBeNull();
  });

  it('REQ-736: a callback without its flow cookie fails and signs no one in', async () => {
    const start = await h.app.inject({ method: 'GET', url: '/auth/sso/start?email=y@acme.test' });
    const query = idp.authorize(String(start.headers.location), {
      sub: 'sub-y',
      email: 'y@acme.test',
      email_verified: true,
    });
    const callback = await h.app.inject({ method: 'GET', url: `/auth/sso/callback?${query}` });
    expect(callback.headers.location).toBe('/console/#/sign-in?error=sso_failed');
    expect(await membership('y@acme.test')).toBeNull();
  });
});

describe('org SSO enforcement and MFA trust (REQ-736 part three)', () => {
  const admin = (method: 'PUT' | 'PATCH', path: string, body: unknown) =>
    h.app.inject({
      method,
      url: path,
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      payload: JSON.stringify(body),
    });
  const passwordLogin = (email: string) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'content-type': 'application/json', 'x-relay-csrf': '1' },
      payload: JSON.stringify({ email, password: 'not-the-password', code: '123456' }),
    });

  it('REQ-736: an org that says its IdP enforces MFA accepts a token with no amr', async () => {
    const put = await admin('PUT', '/orgs/acme-sso/sso', {
      issuer: 'https://idp.acme.test',
      client_id: idp.clientId,
      join_role: 'editor',
      mfa: 'idp',
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(JSON.parse(put.body)).toMatchObject({ mfa: 'idp', secret_set: true });
    const { callback } = await signIn('google@acme.test', { amr: null });
    expect(callback?.headers.location).toBe('/console/');
    expect((await membership('google@acme.test'))?.org).toBe('member');
  });

  it('REQ-736: under enforcement a password sign-in in the domain gets sso_required, and SSO links the password user', async () => {
    const id = `usr_${randomUUID()}`;
    await owner.db.insertInto('users').values({ id, email: 'pw@acme.test' }).execute();
    await owner.db
      .insertInto('user_credentials')
      .values({ user_id: id, password_hash: '$argon2id$v=19$x', totp_secret: Buffer.alloc(20, 1) })
      .execute();
    expect((await passwordLogin('pw@acme.test')).statusCode).toBe(401);
    const on = await admin('PATCH', '/orgs/acme-sso/sso', { enforced: true });
    expect(on.statusCode, on.body).toBe(200);
    const refused = await passwordLogin('PW@acme.test');
    expect(refused.statusCode).toBe(403);
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: 'sso_required' } });
    // Other domains keep their password sign-in.
    expect((await passwordLogin('ana@founders.test')).statusCode).toBe(401);
    // Single mode, or an api without the org's sign-in wired (no public URL), never enforces:
    // there would be no way in.
    setTenancyMode('single');
    try {
      expect((await passwordLogin('pw@acme.test')).statusCode).toBe(401);
    } finally {
      setTenancyMode('multi');
    }
    const noPublicUrl: Record<string, string> = { ...ENV };
    delete noPublicUrl.RELAY_PUBLIC_URL;
    const unwired = await startApi({ database: owner.tdb, purgeLogin: false, env: noPublicUrl });
    try {
      const res = await unwired.app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { 'content-type': 'application/json', 'x-relay-csrf': '1' },
        payload: JSON.stringify({ email: 'pw@acme.test', password: 'nope', code: '123456' }),
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await unwired.close();
    }
    const { callback } = await signIn('pw@acme.test');
    expect(callback?.headers.location).toBe('/console/');
    expect(await membership('pw@acme.test')).toMatchObject({ id, org: 'member', ws: 'editor' });
    const off = await admin('PATCH', '/orgs/acme-sso/sso', { enforced: false });
    expect(off.statusCode, off.body).toBe(200);
    expect((await passwordLogin('pw@acme.test')).statusCode).toBe(401);
  });
});
