import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessPolicy, SwitcherOrg } from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-729: the org access policy routes on a multi-mode api, through a relay_api login.
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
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

const send = (
  headers: Record<string, string>,
  method: 'GET' | 'PUT',
  url: string,
  body?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: { ...headers, ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

let ana: Person;
let zed: Person;
let mo: Person;
let stranger: Person;
let orgId: string;

// Ana owns the org, Zed is an admin and Mo a plain member.
async function team(slug: string): Promise<void> {
  const made = await h.app.inject({
    method: 'POST',
    url: '/orgs',
    headers: { ...ana.headers, ...JSON_TYPE },
    payload: JSON.stringify({ name: slug, slug }),
  });
  expect(made.statusCode, made.body).toBe(201);
  orgId = SwitcherOrg.parse(JSON.parse(made.body)).id;
  await owner.db
    .insertInto('org_memberships')
    .values([
      { user_id: zed.id, org_id: orgId, role: 'admin' },
      { user_id: mo.id, org_id: orgId, role: 'member' },
    ])
    .execute();
}

beforeAll(async () => {
  setTenancyMode('multi');
  owner = await startApi({ env: ENV });
  ana = await person('ana@example.com');
  zed = await person('zed@example.com');
  mo = await person('mo@example.com');
  stranger = await person('stranger@example.com');
  const login = `relay_oap_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
  });
  await team('access-one');
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
});

describe('org access policy routes (REQ-729)', () => {
  it('REQ-729: an org with no policy reads invite only, with SSO off', async () => {
    const res = await send(zed.headers, 'GET', '/orgs/access-one/access');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(AccessPolicy.parse(JSON.parse(res.body))).toEqual({
      mode: 'invite_only',
      domains: [],
      domain_status: [],
      default_role: 'viewer',
      locked_by_env: false,
      sso: { provider: 'none', issuer: null, enforced: false },
      updated_at: null,
    });
  });

  it('REQ-729: each listed domain shows its DNS state, with the TXT record for a pending one', async () => {
    const challenge = randomBytes(24).toString('base64url');
    await owner.db
      .insertInto('org_domains')
      .values([
        {
          org_id: orgId,
          domain: 'acme.io',
          challenge: randomBytes(24).toString('base64url'),
          verified_at: new Date(),
        },
        { org_id: orgId, domain: 'acme.dev', challenge },
      ])
      .execute();
    const put = await send(ana.headers, 'PUT', '/orgs/access-one/access', {
      mode: 'allowed_domains',
      domains: ['acme.io', 'acme.dev', 'acme.org'],
      default_role: 'editor',
    });
    expect(put.statusCode, put.body).toBe(200);
    const body = AccessPolicy.parse(JSON.parse(put.body));
    expect(body).toMatchObject({ mode: 'allowed_domains', default_role: 'editor' });
    expect(body.updated_at).not.toBeNull();
    expect(body.domain_status).toEqual([
      { domain: 'acme.io', state: 'verified', txt_name: null, txt_value: null },
      {
        domain: 'acme.dev',
        state: 'pending',
        txt_name: '_relay-challenge.acme.dev',
        txt_value: `relay-domain-verification=${challenge}`,
      },
      { domain: 'acme.org', state: 'unclaimed', txt_name: null, txt_value: null },
    ]);
    const read = AccessPolicy.parse(
      JSON.parse((await send(zed.headers, 'GET', '/orgs/access-one/access')).body),
    );
    expect(read.domain_status.map((d) => d.state)).toEqual(['verified', 'pending', 'unclaimed']);
  });

  it("REQ-729: a multi-mode org can't open to anyone, and bad bodies are refused", async () => {
    const anyone = await send(ana.headers, 'PUT', '/orgs/access-one/access', {
      mode: 'anyone',
      domains: [],
      default_role: 'viewer',
    });
    expect(anyone.statusCode).toBe(400);
    for (const body of [
      { mode: 'allowed_domains', domains: [], default_role: 'viewer' },
      { mode: 'invite_only', domains: ['a.io', 'a.io'], default_role: 'viewer' },
      { mode: 'invite_only', domains: [], default_role: 'owner' },
    ]) {
      expect((await send(ana.headers, 'PUT', '/orgs/access-one/access', body)).statusCode).toBe(
        400,
      );
    }
  });

  it("REQ-729: the sso block names the org's provider, its issuer and whether it is enforced", async () => {
    await owner.tdb.pool.query(
      `INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek, enforced)
       VALUES ($1, 'https://idp.example.com', 'relay-app', $2, 'kek_test', true)`,
      [orgId, randomBytes(48)],
    );
    const oidc = AccessPolicy.parse(
      JSON.parse((await send(zed.headers, 'GET', '/orgs/access-one/access')).body),
    );
    expect(oidc.sso).toEqual({
      provider: 'oidc',
      issuer: 'https://idp.example.com',
      enforced: true,
    });
    const made = await h.app.inject({
      method: 'POST',
      url: '/orgs',
      headers: { ...ana.headers, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'access-two', slug: 'access-two' }),
    });
    expect(made.statusCode, made.body).toBe(201);
    await owner.tdb.pool.query(
      `INSERT INTO org_sso (org_id, protocol, saml_entry_point, saml_idp_issuer, saml_idp_certs)
       VALUES ($1, 'saml', 'https://saml.example.com/sso', 'urn:example:idp', $2)`,
      [
        SwitcherOrg.parse(JSON.parse(made.body)).id,
        '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----',
      ],
    );
    const saml = AccessPolicy.parse(
      JSON.parse((await send(ana.headers, 'GET', '/orgs/access-two/access')).body),
    );
    expect(saml.sso).toEqual({ provider: 'saml', issuer: 'urn:example:idp', enforced: false });
  });

  it('REQ-729: members get 403, strangers 404, no session 401 and a write without the CSRF header 403', async () => {
    const write = { mode: 'invite_only', domains: [], default_role: 'viewer' };
    expect((await send(mo.headers, 'GET', '/orgs/access-one/access')).statusCode).toBe(403);
    expect((await send(mo.headers, 'PUT', '/orgs/access-one/access', write)).statusCode).toBe(403);
    expect((await send(stranger.headers, 'GET', '/orgs/access-one/access')).statusCode).toBe(404);
    expect((await send(stranger.headers, 'PUT', '/orgs/access-one/access', write)).statusCode).toBe(
      404,
    );
    expect((await send({}, 'GET', '/orgs/access-one/access')).statusCode).toBe(401);
    const noCsrf = { cookie: ana.headers.cookie ?? '' };
    expect((await send(noCsrf, 'PUT', '/orgs/access-one/access', write)).statusCode).toBe(403);
  });
});
