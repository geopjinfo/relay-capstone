import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MyOrgs, SlugCheck, WORKSPACE_HEADER } from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-730, REQ-731: the switcher's org routes on a multi-mode api, through a relay_api login so
// every read meets the row policies as in production.
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
};
let owner: ApiHarness;
let h: ApiHarness;

async function user(email: string) {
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
  const [cookie] = sessionCookie(minted.token, 60).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  return { id, headers: { cookie, 'x-relay-csrf': '1' } };
}

let ana: Awaited<ReturnType<typeof user>>;
let ben: Awaited<ReturnType<typeof user>>;
let cam: Awaited<ReturnType<typeof user>>;

beforeAll(async () => {
  setTenancyMode('multi');
  owner = await startApi({ env: ENV });
  ana = await user('ana@example.com');
  ben = await user('ben@example.com');
  cam = await user('cam@example.com');
  await owner.db
    .insertInto('organizations')
    .values([
      { id: 'org_sw_a', name: 'Acme', slug: 'acme' },
      { id: 'org_sw_b', name: 'Beta', slug: 'beta' },
    ])
    .execute();
  await owner.db
    .insertInto('workspaces')
    .values([
      { id: 'ws_sw_ops', org_id: 'org_sw_a', name: 'Ops', slug: 'ops' },
      { id: 'ws_sw_dev', org_id: 'org_sw_a', name: 'Dev', slug: 'dev' },
      { id: 'ws_sw_b', org_id: 'org_sw_b', name: 'Main', slug: 'main' },
    ])
    .execute();
  await owner.db
    .insertInto('org_memberships')
    .values([
      { user_id: ana.id, org_id: 'org_sw_a', role: 'admin' },
      { user_id: ben.id, org_id: 'org_sw_b', role: 'owner' },
      { user_id: cam.id, org_id: 'org_sw_a', role: 'member' },
    ])
    .execute();
  await owner.db
    .insertInto('workspace_memberships')
    .values([
      { workspace_id: 'ws_sw_ops', user_id: ana.id, role: 'editor' },
      { workspace_id: 'ws_sw_dev', user_id: ana.id, role: 'owner' },
      { workspace_id: 'ws_sw_b', user_id: ben.id, role: 'owner' },
    ])
    .execute();
  const login = `relay_sw_${randomBytes(5).toString('hex')}`;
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
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
});

describe('org switcher routes (REQ-730, REQ-731)', () => {
  it('REQ-731: /me/orgs answers without a workspace header and lists only the caller’s orgs', async () => {
    const res = await h.app.inject({ url: '/me/orgs', headers: ana.headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const body = MyOrgs.parse(JSON.parse(res.body));
    expect(body.orgs).toEqual([
      {
        id: 'org_sw_a',
        slug: 'acme',
        name: 'Acme',
        role: 'admin',
        personal: false,
        workspaces: [
          { id: 'ws_sw_dev', slug: 'dev', name: 'Dev', role: 'owner', archived: false },
          { id: 'ws_sw_ops', slug: 'ops', name: 'Ops', role: 'editor', archived: false },
        ],
      },
    ]);
    expect(body.last_used).toBeNull();
    expect(body.can_create_org).toBe(true);
    expect(res.body).not.toContain('beta');
  });

  it('REQ-731: a signed-in request in a workspace makes it the last used one', async () => {
    const acted = await h.app.inject({
      url: '/workflows',
      headers: { ...ana.headers, [WORKSPACE_HEADER]: 'ws_sw_ops' },
    });
    expect(acted.statusCode, acted.body).toBe(200);
    // The write is fire-and-forget; give it a moment.
    await expect
      .poll(async () => {
        const res = await h.app.inject({ url: '/me/orgs', headers: ana.headers });
        return MyOrgs.parse(JSON.parse(res.body)).last_used;
      })
      .toEqual({ org_id: 'org_sw_a', workspace_id: 'ws_sw_ops' });
  });

  it('REQ-731: without a live session the org routes are 401', async () => {
    expect((await h.app.inject({ url: '/me/orgs' })).statusCode).toBe(401);
    expect((await h.app.inject({ url: '/slugs/check?kind=org&slug=abc' })).statusCode).toBe(401);
    const forged = sessionCookie(mintSessionToken().token, 60).split(';')[0] ?? '';
    const res = await h.app.inject({ url: '/me/orgs', headers: { cookie: forged } });
    expect(res.statusCode).toBe(401);
    const ended = await user('ended@example.com');
    await owner.db.deleteFrom('sessions').where('user_id', '=', ended.id).execute();
    expect((await h.app.inject({ url: '/me/orgs', headers: ended.headers })).statusCode).toBe(401);
  });

  it("REQ-730: /slugs/check says taken, free, reserved or invalid, and another org's names stay hidden", async () => {
    const check = async (query: string, who = ana) => {
      const res = await h.app.inject({ url: `/slugs/check?${query}`, headers: who.headers });
      return {
        status: res.statusCode,
        body: res.statusCode === 200 ? SlugCheck.parse(JSON.parse(res.body)) : res.body,
      };
    };
    const raw = await h.app.inject({
      url: '/slugs/check?kind=org&slug=beta',
      headers: ana.headers,
    });
    expect(raw.headers['cache-control']).toBe('private, no-store');
    expect(await check('kind=org&slug=beta')).toEqual({
      status: 200,
      body: { slug: 'beta', available: false, reason: 'taken' },
    });
    expect((await check('kind=org&slug=brand-new')).body).toEqual({
      slug: 'brand-new',
      available: true,
      reason: null,
    });
    expect((await check('kind=org&slug=settings')).body).toMatchObject({ reason: 'reserved' });
    expect((await check('kind=org&slug=Nope')).body).toMatchObject({ reason: 'invalid' });
    expect((await check('kind=workspace&slug=ops&org=acme')).body).toMatchObject({
      reason: 'taken',
    });
    expect((await check('kind=workspace&slug=main&org=acme')).body).toMatchObject({
      available: true,
    });
    // Beta is Ben's: to Ana it is missing, whatever its workspaces are called.
    expect((await check('kind=workspace&slug=main&org=beta')).status).toBe(404);
    expect((await check('kind=workspace&slug=main')).status).toBe(400);
    // A plain org member can't create workspaces, so isn't told which names are taken.
    expect((await check('kind=workspace&slug=ops&org=acme', cam)).status).toBe(403);
    expect((await check('kind=workspace&slug=main&org=beta', ben)).body).toMatchObject({
      reason: 'taken',
    });
  });
});
