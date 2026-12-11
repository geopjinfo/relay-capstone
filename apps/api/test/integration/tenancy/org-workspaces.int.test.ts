import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MyOrgs, OrgWorkspace, OrgWorkspaces, SwitcherOrg } from '@relay/contract';
import { PLAN_CATALOG } from '@relay/engine';
import { createSessionRepository } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-730: org and workspace writes on a multi-mode api, through a relay_api login.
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
  const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
  return { id, headers: { cookie, 'x-relay-csrf': '1' } };
}

let ana: Awaited<ReturnType<typeof user>>;
let mo: Awaited<ReturnType<typeof user>>;
let stranger: Awaited<ReturnType<typeof user>>;

const send = (
  who: { headers: Record<string, string> },
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  body?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: { ...who.headers, ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

beforeAll(async () => {
  setTenancyMode('multi');
  owner = await startApi({ env: ENV });
  ana = await user('ana@example.com');
  mo = await user('mo@example.com');
  stranger = await user('stranger@example.com');
  const login = `relay_ow_${randomBytes(5).toString('hex')}`;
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
  // Each test below starts from this org: Ana owns it, Mo is a plain member.
  const made = await send(ana, 'POST', '/orgs', { name: 'Northwind', slug: 'northwind' });
  expect(made.statusCode, made.body).toBe(201);
  await owner.db
    .insertInto('org_memberships')
    .values({ user_id: mo.id, org_id: (await orgId('northwind')) ?? '', role: 'member' })
    .execute();
  // The free plan holds one workspace (REQ-752); these tests make several.
  await owner.db
    .updateTable('org_plans')
    .set({ limits: JSON.stringify({ workspaces: 10 }) })
    .where('org_id', '=', (await orgId('northwind')) ?? '')
    .execute();
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
});

describe('org and workspace writes (REQ-730)', () => {
  it('REQ-730: anyone signed in makes an org with a default workspace and lands in it as owner', async () => {
    const res = await send(ana, 'POST', '/orgs', { name: 'Southwind', slug: 'southwind' });
    expect(res.statusCode, res.body).toBe(201);
    const org = SwitcherOrg.parse(JSON.parse(res.body));
    expect(org).toMatchObject({ slug: 'southwind', role: 'owner', personal: false });
    expect(org.id).toMatch(/^org_[0-9A-Z]{26}$/);
    expect(org.workspaces).toEqual([
      expect.objectContaining({ slug: 'default', role: 'owner', archived: false }),
    ]);
    const mine = MyOrgs.parse(JSON.parse((await send(ana, 'GET', '/me/orgs')).body));
    expect(mine.orgs.map((o) => o.slug)).toContain('southwind');
    // The free plan row matches the catalog the billing pages show.
    const plan = await owner.db
      .selectFrom('org_plans')
      .select(['plan_key', 'limits'])
      .where('org_id', '=', org.id)
      .executeTakeFirstOrThrow();
    const free = PLAN_CATALOG.find((p) => p.key === 'free');
    expect(plan.plan_key).toBe('free');
    expect(plan.limits).toEqual(
      Object.fromEntries(Object.entries(free?.limits ?? {}).filter(([, v]) => v !== null)),
    );

    const dup = await send(mo, 'POST', '/orgs', { name: 'Other', slug: 'southwind' });
    expect(dup.statusCode).toBe(409);
    expect(JSON.parse(dup.body)).toMatchObject({ error: { code: 'slug_taken' } });
    expect((await send(mo, 'POST', '/orgs', { name: 'X', slug: 'settings' })).statusCode).toBe(400);
    expect((await send(mo, 'POST', '/orgs', { name: 'X', slug: 'No Good' })).statusCode).toBe(400);
  });

  it('REQ-730: every unsafe org call needs the CSRF header', async () => {
    const calls: ['POST' | 'PATCH', string, unknown][] = [
      ['POST', '/orgs', { name: 'No Csrf', slug: 'no-csrf' }],
      ['PATCH', '/orgs/northwind', { name: 'No Csrf' }],
      ['POST', '/orgs/northwind/workspaces', { name: 'No Csrf', slug: 'no-csrf' }],
      ['PATCH', '/orgs/northwind/workspaces/default', { name: 'No Csrf' }],
      ['POST', '/orgs/northwind/workspaces/default/archive', undefined],
      ['POST', '/orgs/northwind/workspaces/default/unarchive', undefined],
    ];
    for (const [method, url, body] of calls) {
      const res = await h.app.inject({
        method,
        url,
        headers: { cookie: ana.headers.cookie, ...(body === undefined ? {} : JSON_TYPE) },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.body, `${method} ${url}`).toMatch(/x-relay-csrf/);
    }
  });

  it('REQ-730: org admins create, rename, archive and restore workspaces; members and strangers cannot', async () => {
    const made = await send(ana, 'POST', '/orgs/northwind/workspaces', {
      name: 'Ops',
      slug: 'ops',
    });
    expect(made.statusCode, made.body).toBe(201);
    expect(OrgWorkspace.parse(JSON.parse(made.body))).toMatchObject({
      slug: 'ops',
      name: 'Ops',
      members: 1,
      runs_this_period: 0,
      archived: false,
    });
    expect(
      (await send(ana, 'POST', '/orgs/northwind/workspaces', { name: 'Ops 2', slug: 'ops' }))
        .statusCode,
    ).toBe(409);
    expect(
      (await send(mo, 'POST', '/orgs/northwind/workspaces', { name: 'Mine', slug: 'mine' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await send(stranger, 'POST', '/orgs/northwind/workspaces', { name: 'Mine', slug: 'mine' }))
        .statusCode,
    ).toBe(404);

    expect(
      (await send(ana, 'PATCH', '/orgs/northwind/workspaces/ops', { name: 'Operations' }))
        .statusCode,
    ).toBe(204);
    expect((await send(ana, 'POST', '/orgs/northwind/workspaces/ops/archive')).statusCode).toBe(
      204,
    );
    const listed = OrgWorkspaces.parse(
      JSON.parse((await send(mo, 'GET', '/orgs/northwind/workspaces')).body),
    );
    expect(listed.workspaces.map((w) => [w.slug, w.name, w.archived])).toEqual([
      ['default', 'Default workspace', false],
      ['ops', 'Operations', true],
    ]);
    expect((await send(ana, 'POST', '/orgs/northwind/workspaces/ops/unarchive')).statusCode).toBe(
      204,
    );
    expect(
      (await send(mo, 'PATCH', '/orgs/northwind/workspaces/ops', { name: 'Mine' })).statusCode,
    ).toBe(403);
    expect(
      (await send(stranger, 'PATCH', '/orgs/northwind/workspaces/ops', { name: 'Mine' }))
        .statusCode,
    ).toBe(404);
    const clash = await send(ana, 'PATCH', '/orgs/northwind/workspaces/ops', { slug: 'default' });
    expect(clash.statusCode).toBe(409);
    expect(JSON.parse(clash.body)).toMatchObject({ error: { code: 'slug_taken' } });
    expect((await send(mo, 'POST', '/orgs/northwind/workspaces/ops/archive')).statusCode).toBe(403);
    expect((await send(ana, 'POST', '/orgs/northwind/workspaces/none/archive')).statusCode).toBe(
      404,
    );
    expect((await send(stranger, 'GET', '/orgs/northwind/workspaces')).statusCode).toBe(404);
  });

  it('REQ-734: owner PATCH personal false clears the flag; admin, member and outsider cannot', async () => {
    const admin = await user('admin@example.com');
    const soloRes = await send(ana, 'POST', '/orgs', {
      name: 'Solo Personal',
      slug: 'solo-personal',
    });
    const solo = SwitcherOrg.parse(JSON.parse(soloRes.body));
    await owner.db
      .updateTable('organizations')
      .set({ personal: true })
      .where('id', '=', solo.id)
      .execute();
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: admin.id, org_id: solo.id, role: 'admin' })
      .execute();
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: mo.id, org_id: solo.id, role: 'member' })
      .execute();

    expect(
      (await send(admin, 'PATCH', '/orgs/solo-personal', { personal: false })).statusCode,
    ).toBe(403);
    expect((await send(mo, 'PATCH', '/orgs/solo-personal', { personal: false })).statusCode).toBe(
      403,
    );
    expect(
      (await send(stranger, 'PATCH', '/orgs/solo-personal', { personal: false })).statusCode,
    ).toBe(404);
    expect((await send(ana, 'PATCH', '/orgs/solo-personal', { personal: true })).statusCode).toBe(
      400,
    );

    const patched = await send(ana, 'PATCH', '/orgs/solo-personal', {
      name: 'Solo Team',
      slug: 'solo-team',
      personal: false,
    });
    expect(patched.statusCode, patched.body).toBe(204);
    const mine = MyOrgs.parse(JSON.parse((await send(ana, 'GET', '/me/orgs')).body));
    expect(mine.orgs.find((o) => o.slug === 'solo-team')).toMatchObject({
      name: 'Solo Team',
      personal: false,
    });
    const audited = await owner.tdb.pool.query<{ same_tx: boolean; summary: unknown }>(
      `SELECT a.tx_id::text = o.xmin::text AS same_tx, a.summary
         FROM (SELECT tx_id, summary FROM audit_events
                WHERE target_id = $1 AND action = 'org_made_team'
                ORDER BY occurred_at DESC LIMIT 1) a,
              organizations o
        WHERE o.id = $1`,
      [solo.id],
    );
    expect(audited.rows[0]).toMatchObject({
      same_tx: true,
      summary: { name: 'Solo Team', slug: 'solo-team', personal: false },
    });

    const teamNoop = await send(ana, 'PATCH', '/orgs/solo-team', { personal: false });
    expect(teamNoop.statusCode).toBe(400);
    expect(JSON.parse(teamNoop.body)).toMatchObject({ error: { code: 'invalid_request' } });

    const secondRes = await send(ana, 'POST', '/orgs', { name: 'Solo Two', slug: 'solo-two' });
    const second = SwitcherOrg.parse(JSON.parse(secondRes.body));
    await owner.db
      .updateTable('organizations')
      .set({ personal: true })
      .where('id', '=', second.id)
      .execute();
    expect((await send(ana, 'PATCH', '/orgs/solo-two', { personal: false })).statusCode).toBe(204);
    const again = MyOrgs.parse(JSON.parse((await send(ana, 'GET', '/me/orgs')).body));
    expect(again.orgs.find((o) => o.slug === 'solo-two')?.personal).toBe(false);
  });

  it('REQ-730: an org admin renames the org; a member cannot and a taken slug is refused', async () => {
    await send(stranger, 'POST', '/orgs', { name: 'Taken', slug: 'taken-name' });
    expect((await send(ana, 'PATCH', '/orgs/northwind', { slug: 'taken-name' })).statusCode).toBe(
      409,
    );
    expect((await send(mo, 'PATCH', '/orgs/northwind', { name: 'Mo Inc' })).statusCode).toBe(403);
    expect((await send(ana, 'PATCH', '/orgs/northwind', {})).statusCode).toBe(400);
    expect(
      (await send(ana, 'PATCH', '/orgs/northwind', { name: 'Northwind Ltd' })).statusCode,
    ).toBe(204);
    const mine = MyOrgs.parse(JSON.parse((await send(ana, 'GET', '/me/orgs')).body));
    expect(mine.orgs.find((o) => o.slug === 'northwind')?.name).toBe('Northwind Ltd');
    expect(
      (await send(ana, 'PATCH', '/orgs/northwind', { slug: 'northwind-ltd' })).statusCode,
    ).toBe(204);
    expect((await send(ana, 'GET', '/orgs/northwind-ltd/workspaces')).statusCode).toBe(200);
    expect(
      (await send(ana, 'PATCH', '/orgs/northwind-ltd', { slug: 'northwind' })).statusCode,
    ).toBe(204);
  });

  it("REQ-730: an org's last active workspace can't be archived", async () => {
    expect(
      (await send(stranger, 'POST', '/orgs', { name: 'Solo', slug: 'solo-org' })).statusCode,
    ).toBe(201);
    const res = await send(stranger, 'POST', '/orgs/solo-org/workspaces/default/archive');
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'forbidden' } });
    expect(res.body).toMatch(/active workspace/);
  });
});

async function orgId(slug: string): Promise<string | undefined> {
  const row = await owner.db
    .selectFrom('organizations')
    .select('id')
    .where('slug', '=', slug)
    .executeTakeFirst();
  return row?.id;
}
