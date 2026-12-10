import { randomBytes, randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrgDomain, OrgSso, SwitcherOrg } from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { allowKey, createGuardedFetch, createSsrfGuardedAgent } from '@relay/clients';
import { createOrgProviderFactory } from '../../../src/lib/org-sso-providers.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { startMockIdp, type MockAccount, type MockIdp } from '../../support/mock-oidc.js';
import { startMockSamlIdp, type MockSamlIdp, type SamlAccount } from '../../support/mock-saml.js';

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

  const BOSS_PASSWORD = 'correct horse battery staple';
  const BOSS_TOTP = randomBytes(20);
  const login = (email: string, password: string, code: string) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'content-type': 'application/json', 'x-relay-csrf': '1' },
      payload: JSON.stringify({ email, password, code }),
    });
  const codeNow = () => totpAt(BOSS_TOTP, Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS));

  // A person in the org's own domain with a password and an authenticator app; once per email.
  async function inDomain(email: string, role: 'owner' | 'member', totp = true): Promise<string> {
    const known = await owner.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();
    if (known !== undefined) return known.id;
    const id = `usr_${randomUUID()}`;
    await owner.db
      .insertInto('users')
      .values({ id, email, email_verified_at: new Date() })
      .execute();
    await owner.db
      .insertInto('user_credentials')
      .values({
        user_id: id,
        password_hash: await createArgon2Hasher().hash(BOSS_PASSWORD),
        totp_secret: totp ? BOSS_TOTP : null,
      })
      .execute();
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: id, org_id: orgId, role })
      .execute();
    return id;
  }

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
    // No owner could sign in through anything else yet, so enforcing would lock the org out.
    const early = await admin('PATCH', '/orgs/acme-sso/sso', { enforced: true });
    expect(early.statusCode).toBe(400);
    expect(JSON.parse(early.body)).toMatchObject({ error: { message: /an owner needs/ } });
    await inDomain('boss@acme.test', 'owner');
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

  it('REQ-736: under enforcement a break-glass owner signs in with password and code, and nobody else gets past', async () => {
    await inDomain('boss@acme.test', 'owner');
    const read = OrgSso.parse(
      JSON.parse((await h.app.inject({ url: '/orgs/acme-sso/sso', headers: ownerHeaders })).body),
    );
    // Ready owners first; Ana has no authenticator app.
    expect(read.break_glass[0]).toMatchObject({ email: 'boss@acme.test', ready: true });
    expect(read.break_glass).toContainEqual(
      expect.objectContaining({ email: 'ana@founders.test', ready: false }),
    );
    await inDomain('staff@acme.test', 'member');
    await inDomain('nocode@acme.test', 'owner', false);
    expect((await admin('PATCH', '/orgs/acme-sso/sso', { enforced: true })).statusCode).toBe(200);
    try {
      // Right password, but not an owner, or an owner with no authenticator app.
      for (const email of ['staff@acme.test', 'nocode@acme.test']) {
        const res = await login(email, BOSS_PASSWORD, codeNow());
        expect(res.statusCode, email).toBe(403);
        expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'sso_required' } });
      }
      // A wrong password reads the same, so the answer doesn't say who could get in.
      const wrong = await login('boss@acme.test', 'not-the-password', codeNow());
      expect(wrong.statusCode).toBe(403);
      expect(JSON.parse(wrong.body)).toMatchObject({ error: { code: 'sso_required' } });
      // The right password with a wrong code reads the same too.
      const noCode = await login('boss@acme.test', BOSS_PASSWORD, '000000');
      expect(noCode.statusCode).toBe(403);
      expect(JSON.parse(noCode.body)).toMatchObject({ error: { code: 'sso_required' } });
      const ok = await login('Boss@acme.test', BOSS_PASSWORD, codeNow());
      expect(ok.statusCode, ok.body).toBe(200);
      const boss = await membership('boss@acme.test');
      const audit = await owner.db
        .selectFrom('audit_events')
        .select('summary')
        .where('area', '=', 'auth')
        .where('action', '=', 'login')
        .where('outcome', '=', 'success')
        .where('target_id', '=', boss?.id ?? '')
        .executeTakeFirstOrThrow();
      expect(audit.summary).toMatchObject({ method: 'local', break_glass: true });
      // The wrong password counted toward the lockout like any other.
      const failed = await owner.db
        .selectFrom('audit_events')
        .select('summary')
        .where('area', '=', 'auth')
        .where('action', '=', 'login')
        .where('outcome', '=', 'failure')
        .where('target_id', '=', boss?.id ?? '')
        .execute();
      expect(failed.map((f) => JSON.stringify(f.summary))).toContainEqual(
        expect.stringContaining('"reason":"wrong_password"'),
      );
    } finally {
      const off = await admin('PATCH', '/orgs/acme-sso/sso', { enforced: false });
      expect(off.statusCode, off.body).toBe(200);
    }
  });
});

describe('sign-in through an org SAML IdP (REQ-737 part two)', () => {
  const ACS = `${PUBLIC_URL}/auth/sso/saml/acs`;
  const MFA = 'https://refeds.org/profile/mfa';
  const SAML_FLOW =
    /^__Host-relay_sso_saml=org_[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=None$/;
  let saml: MockSamlIdp;
  let samlOrg: string;
  let samlWs: string;
  const as = (method: 'POST' | 'PUT', path: string, body?: unknown) =>
    h.app.inject({
      method,
      url: path,
      headers: {
        ...ownerHeaders,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const putSaml = (idp: MockSamlIdp) =>
    as('PUT', '/orgs/saml-co/sso', {
      protocol: 'saml',
      entry_point: idp.entryPoint,
      idp_issuer: idp.issuer,
      idp_certs: idp.publicKey,
      join_role: 'approver',
    });

  async function start(email: string) {
    const res = await h.app.inject({
      method: 'GET',
      url: `/auth/sso/start?email=${encodeURIComponent(email)}`,
    });
    expect(res.statusCode, res.body).toBe(302);
    const [flow] = setCookies(res.headers['set-cookie']);
    return { location: String(res.headers.location), flow: flow ?? '' };
  }
  const acs = (body: string, flow: string | null) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/sso/saml/acs',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(flow === null ? {} : { cookie: flow.split(';')[0] ?? '' }),
      },
      payload: body,
    });
  async function samlSignIn(email: string, account: Partial<SamlAccount> = {}) {
    const { location, flow } = await start(email);
    return acs(
      saml.respond(location, { nameId: `n-${email}`, email, context: MFA, ...account }),
      flow,
    );
  }
  const memberOf = async (email: string) => {
    const user = await owner.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();
    if (user === undefined) return null;
    const ws = await owner.db
      .selectFrom('workspace_memberships')
      .select('role')
      .where('user_id', '=', user.id)
      .where('workspace_id', '=', samlWs)
      .executeTakeFirst();
    return { id: user.id, ws: ws?.role ?? null };
  };

  beforeAll(async () => {
    const created = await as('POST', '/orgs', { name: 'Saml Co', slug: 'saml-co' });
    expect(created.statusCode, created.body).toBe(201);
    const org = SwitcherOrg.parse(JSON.parse(created.body));
    samlOrg = org.id;
    samlWs = org.workspaces[0]?.id ?? '';
    saml = startMockSamlIdp({ spEntityId: `${PUBLIC_URL}/auth/sso/saml/${samlOrg}`, acsUrl: ACS });
    const put = await putSaml(saml);
    expect(put.statusCode, put.body).toBe(200);
    const claim = await as('POST', '/orgs/saml-co/sso/domains', { domain: 'saml.test' });
    const domain = OrgDomain.parse(JSON.parse(claim.body));
    published.set(domain.txt_name, [domain.txt_value]);
    expect((await as('POST', '/orgs/saml-co/sso/domains/saml.test/verify')).statusCode).toBe(200);
  });

  it('REQ-737: the settings show the IdP and the entity ID and ACS URL to give it', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/orgs/saml-co/sso',
      headers: ownerHeaders,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      provider: 'saml',
      issuer: null,
      client_id: null,
      secret_set: false,
      saml: { entry_point: saml.entryPoint, idp_issuer: saml.issuer },
      saml_sp: { entity_id: `${PUBLIC_URL}/auth/sso/saml/${samlOrg}`, acs_url: ACS },
      join_role: 'approver',
    });
    const bad = await as('PUT', '/orgs/saml-co/sso', {
      protocol: 'saml',
      entry_point: saml.entryPoint,
      idp_issuer: saml.issuer,
      idp_certs: 'not a certificate',
    });
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-737: a new email in the domain is created, joins with the join role and is signed in, once', async () => {
    const { location, flow } = await start('Sam@Saml.test');
    expect(location.startsWith(`${saml.entryPoint}?`)).toBe(true);
    expect(flow).toMatch(SAML_FLOW);
    const body = saml.respond(location, { nameId: 'n-sam', email: 'Sam@Saml.test', context: MFA });
    const res = await acs(body, flow);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/console/');
    const cookies = setCookies(res.headers['set-cookie']);
    expect(cookies.some((c) => c.startsWith('__Host-relay_session='))).toBe(true);
    expect(cookies).toContain(
      '__Host-relay_sso_saml=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None',
    );
    const sam = await memberOf('Sam@Saml.test');
    expect(sam).toMatchObject({ ws: 'approver' });
    const audit = await owner.db
      .selectFrom('audit_events')
      .select('summary')
      .where('area', '=', 'auth')
      .where('action', '=', 'login')
      .where('target_id', '=', sam?.id ?? '')
      .executeTakeFirstOrThrow();
    expect(audit.summary).toMatchObject({ method: 'saml', sso_org_id: samlOrg, created: true });
    // The same post again is a replay.
    expect((await acs(body, flow)).headers.location).toBe('/console/#/sign-in?error=sso_failed');
    expect(logLines.filter((l) => l.includes('SAMLResponse'))).toEqual([]);
  });

  it("REQ-737: one factor, an email outside the org's domains, another entity's audience, no cookie or the OIDC callback are refused", async () => {
    expect((await samlSignIn('one@saml.test', { context: undefined })).headers.location).toBe(
      '/console/#/sign-in?error=mfa_required',
    );
    expect(
      (await samlSignIn('two@saml.test', { email: 'two@founders.test' })).headers.location,
    ).toBe('/console/#/sign-in?error=no_account');
    // An assertion the same IdP made for another org's entity (or the install's) is not this one's.
    expect(
      (await samlSignIn('three@saml.test', { audience: `${PUBLIC_URL}/auth/sso/saml/org_other` }))
        .headers.location,
    ).toBe('/console/#/sign-in?error=sso_failed');
    const { location } = await start('four@saml.test');
    const body = saml.respond(location, {
      nameId: 'n-four',
      email: 'four@saml.test',
      context: MFA,
    });
    expect((await acs(body, null)).headers.location).toBe('/console/#/sign-in?error=sso_failed');
    // A SAML org's flow, even moved into the OIDC callback's cookie, doesn't finish there.
    const five = await start('five@saml.test');
    const value = five.flow.split(';')[0]?.slice('__Host-relay_sso_saml='.length) ?? '';
    const viaOidc = await h.app.inject({
      method: 'GET',
      url: '/auth/sso/callback?code=x&state=y',
      headers: { cookie: `__Host-relay_sso=${value}` },
    });
    expect(viaOidc.headers.location).toBe('/console/#/sign-in?error=sso_failed');
    expect(setCookies(viaOidc.headers['set-cookie'])).toContain(
      '__Host-relay_sso_saml=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None',
    );
    for (const email of ['one', 'two', 'three', 'four', 'five'].map((n) => `${n}@saml.test`)) {
      expect(await memberOf(email)).toBeNull();
    }
    expect(await memberOf('two@founders.test')).toBeNull();
  });

  it("REQ-737: an org's IdP can't reach an account linked by another IdP, even naming its issuer", async () => {
    // The install's own IdP (or any other) linked this person under its entity ID.
    const victim = `usr_${randomUUID()}`;
    await owner.db
      .insertInto('users')
      .values({ id: victim, email: 'boss@founders.test' })
      .execute();
    await owner.db
      .insertInto('user_identities')
      .values({ user_id: victim, issuer: 'https://idp.install.test', subject: 'n-boss' })
      .execute();
    // The org owner names that entity ID for their IdP, with keys they hold.
    const forger = startMockSamlIdp({
      spEntityId: `${PUBLIC_URL}/auth/sso/saml/${samlOrg}`,
      acsUrl: ACS,
      issuer: 'https://idp.install.test',
    });
    expect((await putSaml(forger)).statusCode).toBe(200);
    try {
      const { location, flow } = await start('mallory@saml.test');
      const body = forger.respond(location, {
        nameId: 'n-boss',
        email: 'mallory@saml.test',
        context: MFA,
      });
      const res = await acs(body, flow);
      expect(res.headers.location).toBe('/console/');
      // The assertion signs in a new person for its own email, never the linked one.
      const mallory = await memberOf('mallory@saml.test');
      expect(mallory).toMatchObject({ ws: 'approver' });
      expect(mallory?.id).not.toBe(victim);
      expect(await memberOf('boss@founders.test')).toMatchObject({ id: victim, ws: null });
      const link = await owner.db
        .selectFrom('user_identities')
        .select('issuer')
        .where('user_id', '=', mallory?.id ?? '')
        .executeTakeFirstOrThrow();
      expect(link.issuer.startsWith(`org-saml:${samlOrg}:`)).toBe(true);
    } finally {
      expect((await putSaml(saml)).statusCode).toBe(200);
    }
  });

  it('REQ-737: an org that moved to OIDC mid sign-in refuses the SAML response', async () => {
    const { location, flow } = await start('six@saml.test');
    const moved = await as('PUT', '/orgs/saml-co/sso', {
      issuer: 'https://idp.saml.test',
      client_id: 'relay',
      client_secret: 'moved',
    });
    expect(moved.statusCode, moved.body).toBe(200);
    try {
      const body = saml.respond(location, {
        nameId: 'n-six',
        email: 'six@saml.test',
        context: MFA,
      });
      expect((await acs(body, flow)).headers.location).toBe('/console/#/sign-in?error=sso_failed');
      expect(await memberOf('six@saml.test')).toBeNull();
    } finally {
      expect((await putSaml(saml)).statusCode).toBe(200);
    }
  });
});
