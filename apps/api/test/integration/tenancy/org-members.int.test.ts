import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MyOrgs,
  OrgMember,
  OrgMemberRemoval,
  OrgMembers,
  SwitcherOrg,
  WORKSPACE_HEADER,
} from '@relay/contract';
import { createApiKeyRepository, createSessionRepository } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-733: the org members routes on a multi-mode api, through a relay_api login.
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
  who: Person,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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
  zed = await person('zed@example.com');
  mo = await person('mo@example.com');
  stranger = await person('stranger@example.com');
  const login = `relay_om_${randomBytes(5).toString('hex')}`;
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

describe('org members (REQ-733)', () => {
  it('REQ-733: owners and admins list members with org and workspace roles and two-step state', async () => {
    await team('team-list');
    const res = await send(zed, 'GET', '/orgs/team-list/members');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const list = OrgMembers.parse(JSON.parse(res.body));
    expect(list.current_user_id).toBe(zed.id);
    expect(list.invites).toEqual([]);
    expect(list.members.map((m) => [m.email, m.org_role, m.totp_enabled])).toEqual([
      ['ana@example.com', 'owner', false],
      ['mo@example.com', 'member', false],
      ['zed@example.com', 'admin', false],
    ]);
    expect(list.members.find((m) => m.user_id === mo.id)?.workspaces).toEqual([
      { workspace_id: defaultWs, role: 'editor' },
    ]);
    expect((await send(mo, 'GET', '/orgs/team-list/members')).statusCode).toBe(403);
    expect((await send(stranger, 'GET', '/orgs/team-list/members')).statusCode).toBe(404);
  });

  it("REQ-733: an admin changes a member's roles but never the owner's or their own", async () => {
    await team('team-edit');
    const path = `/orgs/team-edit/members/${mo.id}`;
    const changed = await send(zed, 'PATCH', path, {
      org_role: 'admin',
      workspaces: [{ workspace_id: defaultWs, role: 'viewer' }],
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(OrgMember.parse(JSON.parse(changed.body))).toMatchObject({
      user_id: mo.id,
      org_role: 'admin',
      workspaces: [{ workspace_id: defaultWs, role: 'viewer' }],
    });
    expect(
      (await send(zed, 'PATCH', `/orgs/team-edit/members/${ana.id}`, { org_role: 'member' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await send(zed, 'PATCH', `/orgs/team-edit/members/${zed.id}`, { org_role: 'member' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await send(zed, 'PATCH', `/orgs/team-edit/members/${stranger.id}`, { org_role: 'member' }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await send(zed, 'PATCH', path, {
          workspaces: [{ workspace_id: 'ws_default', role: 'viewer' }],
        })
      ).statusCode,
    ).toBe(400);
    expect((await send(zed, 'PATCH', path, { org_role: 'owner' })).statusCode).toBe(400);
    expect((await send(zed, 'PATCH', path, {})).statusCode).toBe(400);
    expect((await send(stranger, 'PATCH', path, { org_role: 'member' })).statusCode).toBe(404);
  });

  it('REQ-733: removing a member ends their access and API keys in the org; a member may leave', async () => {
    await team('team-remove');
    const minted = mintApiKey('test');
    await createApiKeyRepository(owner.db, { workspaceId: defaultWs }).create({
      id: `key_om${randomBytes(4).toString('hex')}`,
      name: 'mo',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: mo.id,
      expiresAt: null,
    });
    const key = { authorization: `Bearer ${minted.key}` };
    expect((await h.app.inject({ url: '/workflows', headers: key })).statusCode).toBe(200);
    const inWs = { ...mo.headers, [WORKSPACE_HEADER]: defaultWs };
    expect((await h.app.inject({ url: '/workflows', headers: inWs })).statusCode).toBe(200);

    expect((await send(mo, 'DELETE', `/orgs/team-remove/members/${zed.id}`)).statusCode).toBe(403);
    expect((await send(zed, 'DELETE', `/orgs/team-remove/members/${ana.id}`)).statusCode).toBe(403);
    expect((await send(zed, 'DELETE', `/orgs/team-remove/members/${mo.id}`)).statusCode).toBe(204);
    expect((await h.app.inject({ url: '/workflows', headers: key })).statusCode).toBe(401);
    expect((await h.app.inject({ url: '/workflows', headers: inWs })).statusCode).toBe(404);
    const mine = MyOrgs.parse(JSON.parse((await send(mo, 'GET', '/me/orgs')).body));
    expect(mine.orgs.map((o) => o.slug)).not.toContain('team-remove');

    expect((await send(zed, 'DELETE', `/orgs/team-remove/members/${zed.id}`)).statusCode).toBe(204);
    expect((await send(ana, 'DELETE', `/orgs/team-remove/members/${ana.id}`)).statusCode).toBe(403);
    const left = OrgMembers.parse(
      JSON.parse((await send(ana, 'GET', '/orgs/team-remove/members')).body),
    );
    expect(left.members.map((m) => m.email)).toEqual(['ana@example.com']);
  });

  it('REQ-733: the remove dialog reads what removal touches, and Undo brings the member back with their keys', async () => {
    await team('team-undo');
    const minted = mintApiKey('test');
    await createApiKeyRepository(owner.db, { workspaceId: defaultWs }).create({
      id: `key_ou${randomBytes(4).toString('hex')}`,
      name: 'mo',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read'],
      createdByUserId: mo.id,
      expiresAt: null,
    });
    const key = { authorization: `Bearer ${minted.key}` };
    const impact = await send(zed, 'GET', `/orgs/team-undo/members/${mo.id}/removal`);
    expect(impact.statusCode, impact.body).toBe(200);
    expect(impact.headers['cache-control']).toBe('private, no-store');
    expect(OrgMemberRemoval.parse(JSON.parse(impact.body))).toEqual({
      user_id: mo.id,
      blocked: null,
      api_keys: 1,
      approvals: { named: 0, stalled: 0, voted: 0 },
      undo_seconds: 900,
    });
    const own = OrgMemberRemoval.parse(
      JSON.parse((await send(zed, 'GET', `/orgs/team-undo/members/${ana.id}/removal`)).body),
    );
    expect(own.blocked).toBe('protected');
    expect((await send(mo, 'GET', `/orgs/team-undo/members/${zed.id}/removal`)).statusCode).toBe(
      403,
    );
    expect(
      (await send(zed, 'GET', `/orgs/team-undo/members/${stranger.id}/removal`)).statusCode,
    ).toBe(404);
    expect(
      (await send(stranger, 'GET', `/orgs/team-undo/members/${mo.id}/removal`)).statusCode,
    ).toBe(404);

    expect((await send(zed, 'POST', `/orgs/team-undo/members/${mo.id}/restore`)).statusCode).toBe(
      404,
    );
    expect((await send(zed, 'DELETE', `/orgs/team-undo/members/${mo.id}`)).statusCode).toBe(204);
    expect((await h.app.inject({ url: '/workflows', headers: key })).statusCode).toBe(401);
    expect((await send(mo, 'POST', `/orgs/team-undo/members/${mo.id}/restore`)).statusCode).toBe(
      404,
    );
    const back = await send(ana, 'POST', `/orgs/team-undo/members/${mo.id}/restore`);
    expect(back.statusCode, back.body).toBe(200);
    expect(OrgMember.parse(JSON.parse(back.body))).toMatchObject({
      user_id: mo.id,
      org_role: 'member',
      workspaces: [{ workspace_id: defaultWs, role: 'editor' }],
    });
    expect((await h.app.inject({ url: '/workflows', headers: key })).statusCode).toBe(200);
    expect((await send(ana, 'POST', `/orgs/team-undo/members/${mo.id}/restore`)).statusCode).toBe(
      404,
    );
    // Back another way since the removal: the undo has nothing to do.
    expect((await send(zed, 'DELETE', `/orgs/team-undo/members/${mo.id}`)).statusCode).toBe(204);
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: mo.id, org_id: orgId, role: 'member' })
      .execute();
    const again = await send(ana, 'POST', `/orgs/team-undo/members/${mo.id}/restore`);
    expect(again.statusCode, again.body).toBe(409);
    expect(JSON.parse(again.body)).toMatchObject({ error: { code: 'already_member' } });
  });

  it('REQ-733: only the owner hands the org to an existing member, and stays on as an admin', async () => {
    await team('team-move');
    expect(
      (await send(zed, 'POST', '/orgs/team-move/transfer', { user_id: mo.id })).statusCode,
    ).toBe(403);
    expect(
      (await send(ana, 'POST', '/orgs/team-move/transfer', { user_id: stranger.id })).statusCode,
    ).toBe(404);
    expect(
      (await send(ana, 'POST', '/orgs/team-move/transfer', { user_id: ana.id })).statusCode,
    ).toBe(400);
    expect(
      (await send(ana, 'POST', '/orgs/team-move/transfer', { user_id: zed.id })).statusCode,
    ).toBe(204);
    const list = OrgMembers.parse(
      JSON.parse((await send(zed, 'GET', '/orgs/team-move/members')).body),
    );
    expect(list.members.map((m) => [m.email, m.org_role])).toEqual([
      ['ana@example.com', 'admin'],
      ['mo@example.com', 'member'],
      ['zed@example.com', 'owner'],
    ]);
  });

  it('REQ-733: every member change needs the CSRF header', async () => {
    await team('team-csrf');
    const calls: ['PATCH' | 'DELETE' | 'POST', string, unknown][] = [
      ['PATCH', `/orgs/team-csrf/members/${mo.id}`, { org_role: 'admin' }],
      ['DELETE', `/orgs/team-csrf/members/${mo.id}`, undefined],
      ['POST', '/orgs/team-csrf/transfer', { user_id: zed.id }],
      ['POST', `/orgs/team-csrf/members/${mo.id}/restore`, undefined],
    ];
    for (const [method, url, body] of calls) {
      const res = await h.app.inject({
        method,
        url,
        headers: { cookie: ana.headers.cookie ?? '', ...(body === undefined ? {} : JSON_TYPE) },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.body, `${method} ${url}`).toMatch(/x-relay-csrf/);
    }
  });
});
