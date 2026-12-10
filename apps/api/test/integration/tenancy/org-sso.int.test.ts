import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrgDomain, OrgSso, SwitcherOrg } from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-736: the org SSO routes on a multi-mode api, through a relay_api login.
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_ORG_SSO: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
};
const JSON_TYPE = { 'content-type': 'application/json' };
let owner: ApiHarness;
let h: ApiHarness;

interface Person {
  readonly id: string;
  readonly headers: Record<string, string>;
}

async function person(email: string): Promise<Person> {
  const id = `usr_${randomUUID()}`;
  await owner.db.insertInto('users').values({ id, email }).execute();
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
  return { id, headers: { cookie, 'x-relay-csrf': '1' } };
}

// TXT records the test publishes, answered in place of DNS.
const published = new Map<string, string[]>();

const send = (
  who: Person,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: { ...who.headers, ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

let ana: Person;
let zed: Person;
let mo: Person;
let stranger: Person;
let orgId: string;
let defaultWs: string;

// A fresh org each time: Ana owns it, Zed is an admin and Mo a member who edits its default
// workspace.
async function team(slug: string): Promise<void> {
  const res = await send(ana, 'POST', '/orgs', { name: slug, slug });
  expect(res.statusCode, res.body).toBe(201);
  const org = SwitcherOrg.parse(JSON.parse(res.body));
  orgId = org.id;
  defaultWs = org.workspaces[0]?.id ?? '';
  await owner.db
    .insertInto('org_memberships')
    .values([
      { user_id: zed.id, org_id: orgId, role: 'admin' },
      { user_id: mo.id, org_id: orgId, role: 'member' },
    ])
    .execute();
  await owner.db
    .insertInto('workspace_memberships')
    .values([{ workspace_id: defaultWs, user_id: mo.id, role: 'editor' }])
    .execute();
}

beforeAll(async () => {
  setTenancyMode('multi');
  owner = await startApi({ env: ENV });
  ana = await person('ana@example.com');
  // Ana can sign in without the provider, so her orgs may enforce SSO (D-2402).
  await owner.db
    .updateTable('users')
    .set({ email_verified_at: new Date() })
    .where('id', '=', ana.id)
    .execute();
  await owner.db
    .insertInto('user_credentials')
    .values({
      user_id: ana.id,
      password_hash: '$argon2id$v=19$x',
      totp_secret: Buffer.alloc(20, 1),
    })
    .execute();
  zed = await person('zed@example.com');
  mo = await person('mo@example.com');
  stranger = await person('stranger@example.com');
  const login = `relay_osso_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    orgSsoDns: { txt: (name) => Promise.resolve(published.get(name) ?? []) },
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
  });
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
});

describe('org SSO settings (REQ-736)', () => {
  it('REQ-736: the owner sets the provider; the secret is sealed and never shown; admins read it', async () => {
    await team('sso-one');
    const noSecret = await send(ana, 'PUT', '/orgs/sso-one/sso', {
      issuer: 'https://idp.example.com',
      client_id: 'relay-app',
    });
    expect(noSecret.statusCode).toBe(400);
    const loud = await send(ana, 'PUT', '/orgs/sso-one/sso', {
      issuer: 'HTTPS://idp.example.com/a b',
      client_id: 'relay-app',
      client_secret: 'x',
    });
    expect(loud.statusCode).toBe(400);
    const put = await send(ana, 'PUT', '/orgs/sso-one/sso', {
      issuer: 'https://idp.example.com',
      client_id: 'relay-app',
      client_secret: 'very-secret-value',
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.body).not.toContain('very-secret-value');
    expect(put.headers['cache-control']).toBe('private, no-store');
    const read = await send(zed, 'GET', '/orgs/sso-one/sso');
    expect(read.statusCode).toBe(200);
    expect(OrgSso.parse(JSON.parse(read.body))).toMatchObject({
      provider: 'oidc',
      issuer: 'https://idp.example.com',
      client_id: 'relay-app',
      secret_set: true,
      join_role: 'viewer',
      enforced: false,
    });
    const stored = await owner.db
      .selectFrom('org_sso')
      .select(['client_secret_sealed'])
      .where('org_id', '=', orgId)
      .executeTakeFirstOrThrow();
    expect(stored.client_secret_sealed.includes(Buffer.from('very-secret-value'))).toBe(false);
    expect(
      (await send(zed, 'PUT', '/orgs/sso-one/sso', { issuer: 'https://x.example', client_id: 'x' }))
        .statusCode,
    ).toBe(403);
    expect((await send(mo, 'GET', '/orgs/sso-one/sso')).statusCode).toBe(403);
    expect((await send(stranger, 'GET', '/orgs/sso-one/sso')).statusCode).toBe(404);
  });

  it('REQ-736: a claimed domain shows its TXT record, verifying without it is refused, and enforcing needs a verified domain', async () => {
    await team('sso-two');
    await send(ana, 'PUT', '/orgs/sso-two/sso', {
      issuer: 'https://idp.example.com',
      client_id: 'relay-app',
      client_secret: 'very-secret-value',
    });
    const claim = await send(ana, 'POST', '/orgs/sso-two/sso/domains', {
      domain: 'Sso-Two.Example',
    });
    expect(claim.statusCode, claim.body).toBe(201);
    const domain = OrgDomain.parse(JSON.parse(claim.body));
    expect(domain).toMatchObject({
      domain: 'sso-two.example',
      verified: false,
      txt_name: '_relay-challenge.sso-two.example',
    });
    expect(domain.txt_value).toMatch(/^relay-domain-verification=[A-Za-z0-9_-]{32}$/);
    // Nothing is published yet, then a wrong value, then the challenge.
    const verifyPath = '/orgs/sso-two/sso/domains/sso-two.example./verify';
    expect((await send(ana, 'POST', verifyPath)).statusCode).toBe(400);
    expect((await send(ana, 'PATCH', '/orgs/sso-two/sso', { enforced: true })).statusCode).toBe(
      400,
    );
    published.set(domain.txt_name, ['relay-domain-verification=wrong']);
    expect((await send(ana, 'POST', verifyPath)).statusCode).toBe(400);
    published.set(domain.txt_name, ['v=spf1 -all', domain.txt_value]);
    const verify = await send(ana, 'POST', verifyPath);
    expect(verify.statusCode, verify.body).toBe(200);
    expect(OrgDomain.parse(JSON.parse(verify.body))).toMatchObject({ verified: true });
    const enforce = await send(ana, 'PATCH', '/orgs/sso-two/sso', { enforced: true });
    expect(enforce.statusCode, enforce.body).toBe(200);
    expect(OrgSso.parse(JSON.parse(enforce.body)).enforced).toBe(true);
    await team('sso-three');
    const clash = await send(ana, 'POST', '/orgs/sso-three/sso/domains', {
      domain: 'sso-two.example',
    });
    expect(clash.statusCode).toBe(409);
    const gone = await send(ana, 'DELETE', '/orgs/sso-two/sso/domains/sso-two.example');
    expect(gone.statusCode).toBe(204);
    const after = OrgSso.parse(JSON.parse((await send(ana, 'GET', '/orgs/sso-two/sso')).body));
    expect(after).toMatchObject({ enforced: false, domains: [] });
    expect((await send(ana, 'DELETE', '/orgs/sso-two/sso')).statusCode).toBe(204);
    expect((await send(ana, 'DELETE', '/orgs/sso-two/sso')).statusCode).toBe(404);
  });

  it('REQ-736: every unsafe request needs the CSRF header and a session', async () => {
    const noCsrf = await h.app.inject({
      method: 'DELETE',
      url: '/orgs/sso-one/sso',
      headers: { cookie: ana.headers['cookie'] ?? '' },
    });
    expect(noCsrf.statusCode).toBe(403);
    const anon = await h.app.inject({
      method: 'GET',
      url: '/orgs/sso-one/sso',
      headers: { 'x-relay-csrf': '1' },
    });
    expect(anon.statusCode).toBe(401);
  });
});
