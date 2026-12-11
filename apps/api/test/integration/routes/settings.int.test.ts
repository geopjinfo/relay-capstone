import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  CreatedApiKey,
  ErrorBody,
  SessionView,
  Setting,
  SettingHistory,
  SettingsList,
  WorkspaceSetting,
  WorkspaceSettingsList,
  type ApiKeyScope,
} from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { base32Decode } from '../../support/base32.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi({
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_RATE_API_KEY: '42' },
  });
});
afterAll(async () => h.close());

let signIns = 0;
async function signIn(role: WorkspaceRole, orgRole: 'owner' | 'admin' | 'member' = 'member') {
  const password = 'correct horse battery staple';
  signIns += 1;
  const email = `settings-${role}-${String(signIns)}@example.com`;
  const users = createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: createArgon2Hasher(),
  });
  const created = await users.create({
    email,
    password,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole,
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!created.ok) throw new Error(created.error.message);
  const step = Math.floor(Date.now() / 1_000 / TOTP_STEP_SECONDS);
  const code = totpAt(base32Decode(created.value.totpSecretBase32), step);
  const login = await h.app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-relay-csrf': '1' },
    payload: { email, password, code },
  });
  expect(login.statusCode).toBe(200);
  const cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
  return { id: created.value.userId, headers: { cookie, 'x-relay-csrf': '1' } };
}

const base = '/settings/runtime';
const put = (key: string, version: number, value: number | null, headers: Record<string, string>) =>
  h.app.inject({ method: 'PUT', url: `${base}/${key}`, headers, payload: { version, value } });

it('REQ-430: a committed admin write takes effect on the running limiter and the loser leaves no audit', async () => {
  const admin = await signIn('admin');
  const listed = await h.app.inject({ method: 'GET', url: base, headers: admin.headers });
  expect(listed.statusCode).toBe(200);
  expect(SettingsList.parse(listed.json())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: 'api_key', value: 42, source: 'env', version: 0 }),
      expect.objectContaining({
        key: 'profile',
        value: 'production',
        source: 'env',
        readonly: true,
      }),
    ]),
  );

  const hook = () => h.app.inject({ method: 'POST', url: '/hooks/wf_missing' });
  const warm = await hook();
  expect(warm.statusCode).not.toBe(429);
  const writes = await Promise.all([
    put('hook_ip', 0, 1, admin.headers),
    put('hook_ip', 0, 1, admin.headers),
  ]);
  expect(writes.map((res) => res.statusCode).sort()).toEqual([200, 409]);
  const current = await h.app.inject({
    method: 'GET',
    url: `${base}/hook_ip`,
    headers: admin.headers,
  });
  expect(current.statusCode).toBe(200);
  const setting = Setting.parse(current.json());
  expect(setting).toMatchObject({
    value: 1,
    source: 'workspace',
    version: 1,
    changed_by: admin.id,
  });
  expect(setting.scope === 'workspace' && setting.changed_at).toMatch(/^\d{4}-/);
  expect((await hook()).statusCode).toBe(429);

  expect((await put('hook_ip', 1, 2, admin.headers)).statusCode).toBe(200);
  const audit = await h.db
    .selectFrom('audit_events')
    .select(['actor_id', 'summary'])
    .where('action', '=', 'setting_changed')
    .where('target_id', '=', 'hook_ip')
    .orderBy('id')
    .execute();
  expect(audit).toEqual([
    { actor_id: admin.id, summary: { value: { before: null, after: 1 }, version: 1 } },
    { actor_id: admin.id, summary: { value: { before: 1, after: 2 }, version: 2 } },
  ]);
  expect((await put('profile', 0, 1, admin.headers)).statusCode).toBe(403);
});

it('REQ-430: viewer sessions and the demo token cannot access the admin settings routes', async () => {
  const viewer = await signIn('viewer');
  for (const headers of [viewer.headers, AUTH]) {
    expect((await h.app.inject({ method: 'GET', url: base, headers })).statusCode).toBe(403);
    expect((await put('api_key', 0, 100, headers)).statusCode).toBe(403);
  }
});

it('REQ-436: changing the session limits expires existing idle and old sessions', async () => {
  const owner = await signIn('owner');
  const editor = await signIn('editor');
  const approver = await signIn('approver');
  const get = (url: string, headers: Record<string, string>) =>
    h.app.inject({ method: 'GET', url, headers });
  expect((await put('session_idle_minutes', 0, 4, owner.headers)).statusCode).toBe(400);
  expect((await put('session_absolute_hours', 0, 721, owner.headers)).statusCode).toBe(400);
  expect((await put('require_totp_for_admins', 0, 2, owner.headers)).statusCode).toBe(400);
  await h.db
    .updateTable('sessions')
    .set({ last_seen_at: new Date(Date.now() - 6 * 60_000) })
    .where('user_id', '=', editor.id)
    .execute();
  await sql`UPDATE sessions SET created_at = now() - interval '2 hours'
    WHERE user_id = ${approver.id}`.execute(h.db);
  expect((await get('/auth/session', editor.headers)).statusCode).toBe(200);
  expect((await get('/auth/session', approver.headers)).statusCode).toBe(200);
  expect((await put('session_idle_minutes', 0, 5, owner.headers)).statusCode).toBe(200);
  expect((await put('session_absolute_hours', 0, 1, owner.headers)).statusCode).toBe(200);
  for (const { headers } of [editor, approver]) {
    expect((await get('/runs', headers)).statusCode).toBe(401);
    expect((await get('/auth/session', headers)).statusCode).toBe(401);
  }
  const next = await signIn('viewer');
  const session = SessionView.parse((await get('/auth/session', next.headers)).json());
  expect(session.idle_timeout_seconds).toBe(300);
  expect(Date.parse(session.expires_at) - Date.parse(session.created_at)).toBeCloseTo(
    3_600_000,
    -3,
  );
});

it('REQ-436: startup validates the idle override against the stored absolute limit', async () => {
  const owner = await signIn('owner');
  const current = Setting.parse(
    (await h.app.inject({ url: `${base}/session_absolute_hours`, headers: owner.headers })).json(),
  );
  if (current.scope !== 'workspace') throw new Error('Expected a workspace setting');
  expect((await put(current.key, current.version, 24, owner.headers)).statusCode).toBe(200);

  const restarted = await startApi({
    database: h.tdb,
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SESSION_IDLE_MINUTES: '1080',
    },
  });
  try {
    const response = await restarted.app.inject({ url: '/auth/session', headers: owner.headers });
    expect(response.statusCode).toBe(200);
    expect(SessionView.parse(response.json()).idle_timeout_seconds).toBe(18 * 3_600);
  } finally {
    await restarted.close();
  }
});

async function currentVersion(key: string, headers: Record<string, string>) {
  const response = await h.app.inject({ url: `${base}/${key}`, headers });
  const setting = Setting.parse(response.json());
  if (setting.scope !== 'workspace') throw new Error('Expected a workspace setting');
  return setting.version;
}

it('REQ-436: concurrent writes serialize across session limit keys', async () => {
  const { headers } = await signIn('owner');
  const idleKey = 'session_idle_minutes';
  const absoluteKey = 'session_absolute_hours';
  expect((await put(idleKey, await currentVersion(idleKey, headers), 30, headers)).statusCode).toBe(
    200,
  );
  expect(
    (await put(absoluteKey, await currentVersion(absoluteKey, headers), 12, headers)).statusCode,
  ).toBe(200);
  const [idleVersion, absoluteVersion] = await Promise.all([
    currentVersion(idleKey, headers),
    currentVersion(absoluteKey, headers),
  ]);
  const writes = await Promise.all([
    put(idleKey, idleVersion, 90, headers),
    put(absoluteKey, absoluteVersion, 1, headers),
  ]);
  expect(writes.map((response) => response.statusCode).sort()).toEqual([200, 400]);
  const listed = await h.app.inject({ url: base, headers });
  const settings = SettingsList.parse(listed.json());
  const idle = settings.find((setting) => setting.key === idleKey);
  const absolute = settings.find((setting) => setting.key === absoluteKey);
  if (idle?.scope !== 'workspace' || absolute?.scope !== 'workspace') {
    throw new Error('Expected both workspace session limits');
  }
  expect(idle.value).toBeLessThanOrEqual(absolute.value * 60);
  const restarted = await startApi({
    database: h.tdb,
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
  });
  try {
    const session = await restarted.app.inject({ url: '/auth/session', headers });
    expect(session.statusCode).toBe(200);
    expect(SessionView.parse(session.json()).idle_timeout_seconds).toBe(idle.value * 60);
  } finally {
    await restarted.close();
  }
});

it('REQ-436: raising the absolute limit cannot revive a session that expired while it was lower', async () => {
  const { headers } = await signIn('owner');
  const key = 'session_absolute_hours';
  const change = async (hours: number) =>
    put(key, await currentVersion(key, headers), hours, headers);
  expect((await change(12)).statusCode).toBe(200);
  const viewer = await signIn('viewer');
  expect((await change(2)).statusCode).toBe(200);
  await sql`UPDATE sessions SET created_at = now() - interval '3 hours'
    WHERE user_id = ${viewer.id}`.execute(h.db);
  expect((await change(4)).statusCode).toBe(200);
  const response = await h.app.inject({ url: '/auth/session', headers: viewer.headers });
  expect(response.statusCode).toBe(401);
});

it('REQ-436: tightening and raising an org policy preserves other orgs’ sessions', async () => {
  const owner = await signIn('owner', 'owner');
  const otherOrgOnly = await signIn('viewer');
  const bothOrgs = await signIn('viewer');
  const orgId = 'org_session_policy_other';
  const workspaceId = 'ws_session_policy_other';
  await h.db.insertInto('organizations').values({ id: orgId, name: 'Other org' }).execute();
  await h.db
    .insertInto('workspaces')
    .values({ id: workspaceId, org_id: orgId, name: 'Other workspace' })
    .execute();
  for (const { id } of [otherOrgOnly, bothOrgs]) {
    await h.db
      .insertInto('org_memberships')
      .values({ org_id: orgId, user_id: id, role: 'member' })
      .execute();
    await h.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: workspaceId, user_id: id, role: 'viewer' })
      .execute();
  }
  await h.db
    .deleteFrom('workspace_memberships')
    .where('workspace_id', '=', DEFAULT_WORKSPACE_ID)
    .where('user_id', '=', otherOrgOnly.id)
    .execute();
  await h.db
    .deleteFrom('org_memberships')
    .where('org_id', '=', DEFAULT_ORG_ID)
    .where('user_id', '=', otherOrgOnly.id)
    .execute();

  const key = 'session_idle_minutes';
  const change = (version: number, value: number | null) =>
    h.app.inject({
      method: 'PUT',
      url: `/settings/org/${key}`,
      headers: owner.headers,
      payload: { version, value },
    });
  // Clear the workspace override so it inherits the org policy being tested.
  expect(
    (await put(key, await currentVersion(key, owner.headers), null, owner.headers)).statusCode,
  ).toBe(200);
  const age = (userIds: string[]) =>
    h.db
      .updateTable('sessions')
      .set({ last_seen_at: sql<Date>`now() - interval '6 minutes'` })
      .where('user_id', 'in', userIds)
      .execute();
  const remaining = () =>
    h.db
      .selectFrom('sessions')
      .select('user_id')
      .where('user_id', 'in', [otherOrgOnly.id, bothOrgs.id])
      .execute();

  await age([otherOrgOnly.id, bothOrgs.id]);
  expect((await change(0, 5)).statusCode).toBe(200);
  expect(await remaining()).toEqual([{ user_id: otherOrgOnly.id }]);
  expect((await change(1, 30)).statusCode).toBe(200);
  expect(await remaining()).toEqual([{ user_id: otherOrgOnly.id }]);
  expect((await h.app.inject({ url: '/auth/session', headers: bothOrgs.headers })).statusCode).toBe(
    401,
  );
  expect((await change(2, null)).statusCode).toBe(200);
  // Later tests in this file assert the exact org audit trail, so drop the rows this one wrote.
  await h.db
    .deleteFrom('audit_events')
    .where('action', '=', 'org_setting_changed')
    .where('target_id', '=', key)
    .execute();
});

it('REQ-436: an org-level tightening ends sessions of members only in a sibling workspace', async () => {
  const owner = await signIn('owner', 'owner');
  const siblingOnly = await signIn('viewer');
  const workspaceId = 'ws_session_policy_sibling';
  const key = 'session_absolute_hours';
  const stored = await h.db
    .selectFrom('workspace_settings')
    .select('value')
    .where('workspace_id', '=', DEFAULT_WORKSPACE_ID)
    .where('key', '=', key)
    .executeTakeFirst();
  try {
    await h.db
      .insertInto('workspaces')
      .values({ id: workspaceId, org_id: DEFAULT_ORG_ID, name: 'Sibling workspace' })
      .execute();
    await h.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: workspaceId, user_id: siblingOnly.id, role: 'viewer' })
      .execute();
    await h.db
      .deleteFrom('workspace_memberships')
      .where('workspace_id', '=', DEFAULT_WORKSPACE_ID)
      .where('user_id', '=', siblingOnly.id)
      .execute();
    // Inherit the org policy, so the org write below is what changes the effective limit.
    expect(
      (await put(key, await currentVersion(key, owner.headers), null, owner.headers)).statusCode,
    ).toBe(200);
    await sql`UPDATE sessions SET created_at = now() - interval '3 hours'
      WHERE user_id = ${siblingOnly.id}`.execute(h.db);
    const org = await h.app.inject({
      method: 'PUT',
      url: `/settings/org/${key}`,
      headers: owner.headers,
      payload: { version: 0, value: 2 },
    });
    expect(org.statusCode).toBe(200);
    const left = await h.db
      .selectFrom('sessions')
      .select('id')
      .where('user_id', '=', siblingOnly.id)
      .execute();
    expect(left).toEqual([]);
  } finally {
    // Later tests write this org value from version 0 and assert its audit trail, so drop both.
    await h.db
      .deleteFrom('org_settings')
      .where('org_id', '=', DEFAULT_ORG_ID)
      .where('key', '=', key)
      .execute();
    await h.db
      .deleteFrom('audit_events')
      .where('action', '=', 'org_setting_changed')
      .where('target_id', '=', key)
      .execute();
    await h.db
      .deleteFrom('workspace_memberships')
      .where('workspace_id', '=', workspaceId)
      .execute();
    // The workspace_default_project trigger gave it a project.
    await h.db.deleteFrom('projects').where('workspace_id', '=', workspaceId).execute();
    await h.db.deleteFrom('workspaces').where('id', '=', workspaceId).execute();
    await h.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: siblingOnly.id, role: 'viewer' })
      .onConflict((oc) => oc.doNothing())
      .execute();
    // Put back the workspace's own limit, which this test cleared to inherit the org's.
    if (typeof stored?.value === 'number') {
      const restored = await put(
        key,
        await currentVersion(key, owner.headers),
        stored.value,
        owner.headers,
      );
      expect(restored.statusCode).toBe(200);
    }
  }
});

it('REQ-436: restarting with a raised absolute limit cannot revive a session ended under a lower one', async () => {
  const viewer = await signIn('viewer');
  await sql`UPDATE sessions SET created_at = now() - interval '3 hours'
    WHERE user_id = ${viewer.id}`.execute(h.db);
  const env = (absolute: string) => ({
    RELAY_PROFILE: 'production',
    RELAY_LOCAL_LOGIN: 'true',
    RELAY_SESSION_IDLE_MINUTES: '30',
    RELAY_SESSION_ABSOLUTE_HOURS: absolute,
  });
  const short = await startApi({ database: h.tdb, env: env('2') });
  try {
    const ended = await short.app.inject({ url: '/auth/session', headers: viewer.headers });
    expect(ended.statusCode).toBe(401);
  } finally {
    await short.close();
  }
  const raised = await startApi({ database: h.tdb, env: env('24') });
  try {
    const response = await raised.app.inject({ url: '/auth/session', headers: viewer.headers });
    expect(response.statusCode).toBe(401);
  } finally {
    await raised.close();
  }
});

it('REQ-446: only keys with settings:manage can read and write runtime settings', async () => {
  const owner = await signIn('owner');
  async function issue(scope: ApiKeyScope) {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: owner.headers,
      payload: { name: scope, scopes: [scope] },
    });
    expect(response.statusCode, response.body).toBe(201);
    const created = CreatedApiKey.parse(response.json());
    return { id: created.id, headers: { authorization: `Bearer ${created.key}` } };
  }

  const scoped = await issue('settings:manage');
  const unscoped = await issue('runs:read');
  const key = 'hook_workflow';
  const read = (url: string, headers: Record<string, string>) =>
    h.app.inject({ method: 'GET', url, headers });
  const url = `${base}/${key}`;
  const listed = await read(base, scoped.headers);
  expect(listed.statusCode).toBe(200);
  expect(SettingsList.parse(listed.json())).toContainEqual(expect.objectContaining({ key }));
  const initial = await read(url, scoped.headers);
  expect(initial.statusCode).toBe(200);
  expect(Setting.parse(initial.json())).toMatchObject({ key, version: 0 });

  for (const denied of [
    await read(base, unscoped.headers),
    await read(url, unscoped.headers),
    await put(key, 0, 700, unscoped.headers),
  ]) {
    expect(denied.statusCode).toBe(403);
    expect(ErrorBody.parse(denied.json()).error.message).toContain(
      'lacks the settings:manage scope',
    );
  }
  expect((await read('/api-keys', scoped.headers)).statusCode).toBe(403);

  const written = await put(key, 0, 700, scoped.headers);
  expect(written.statusCode).toBe(200);
  const current = await read(url, scoped.headers);
  expect(current.statusCode).toBe(200);
  expect(Setting.parse(current.json())).toMatchObject({
    key,
    value: 700,
    source: 'workspace',
    version: 1,
    changed_by: scoped.id,
  });
  expect(Setting.parse(written.json())).toEqual(Setting.parse(current.json()));
  const audit = await h.db
    .selectFrom('audit_events')
    .select(['actor_id', 'actor_type', 'channel'])
    .where('action', '=', 'setting_changed')
    .where('target_id', '=', key)
    .execute();
  expect(audit).toEqual([{ actor_id: scoped.id, actor_type: 'api_key', channel: 'api' }]);
});

it('REQ-450: an org owner sets what workspaces inherit, a workspace overrides only where allowed', async () => {
  const orgOwner = await signIn('admin', 'owner');
  const admin = await signIn('admin', 'admin');
  const member = await signIn('owner', 'member');
  const putOrg = (
    key: string,
    version: number,
    value: number | null,
    headers: Record<string, string>,
  ) =>
    h.app.inject({
      method: 'PUT',
      url: `/settings/org/${key}`,
      headers,
      payload: { version, value },
    });
  const read = async (key: string) =>
    Setting.parse(
      (
        await h.app.inject({ method: 'GET', url: `${base}/${key}`, headers: orgOwner.headers })
      ).json(),
    );

  // Give the workspace its own values first, at whatever versions earlier tests left.
  const own = async (key: 'hook_workflow' | 'hook_ip', value: number) => {
    const setting = await read(key);
    const res = await put(
      key,
      setting.scope === 'workspace' ? setting.version : 0,
      value,
      admin.headers,
    );
    expect(res.statusCode, res.body).toBe(200);
    return Setting.parse(res.json());
  };
  const workflowRow = await own('hook_workflow', 700);
  await own('hook_ip', 2);

  // A workspace owner who is only an org member can't set org values, nor can the demo token.
  expect((await putOrg('hook_workflow', 0, 900, member.headers)).statusCode).toBe(403);
  expect((await putOrg('hook_workflow', 0, 900, AUTH)).statusCode).toBe(403);

  // hook_workflow lets a workspace override: the workspace's 700 wins.
  const orgWrite = await putOrg('hook_workflow', 0, 900, orgOwner.headers);
  expect(orgWrite.statusCode, orgWrite.body).toBe(200);
  expect(await read('hook_workflow')).toMatchObject({
    value: 700,
    source: 'workspace',
    org_value: 900,
    org_version: 1,
    workspace_override: true,
  });
  // Clearing the workspace value falls back to the org's.
  const workflowVersion = workflowRow.scope === 'workspace' ? workflowRow.version : -1;
  const cleared = await h.app.inject({
    method: 'PUT',
    url: `${base}/hook_workflow`,
    headers: admin.headers,
    payload: { version: workflowVersion, value: null },
  });
  expect(cleared.statusCode, cleared.body).toBe(200);
  expect(Setting.parse(cleared.json())).toMatchObject({
    value: 900,
    source: 'org',
    workspace_value: null,
    version: workflowVersion + 1,
  });

  // hook_ip is bound by an org value: the workspace's own value stays stored but no longer applies.
  expect((await putOrg('hook_ip', 0, 250, admin.headers)).statusCode).toBe(200);
  const bound = await read('hook_ip');
  expect(bound).toMatchObject({ value: 250, source: 'org', readonly: true, workspace_value: 2 });
  const refused = await put(
    'hook_ip',
    bound.scope === 'workspace' ? bound.version : -1,
    3,
    orgOwner.headers,
  );
  expect(refused.statusCode).toBe(403);
  expect(ErrorBody.parse(refused.json()).error.message).toContain('cannot override');
  // Two org writes at the same version: exactly one wins.
  const raced = await Promise.all([
    putOrg('hook_workflow', 1, 800, orgOwner.headers),
    putOrg('hook_workflow', 1, 801, admin.headers),
  ]);
  expect(raced.map((res) => res.statusCode).sort()).toEqual([200, 409]);
  const winner =
    raced[0].statusCode === 200 ? { id: orgOwner.id, value: 800 } : { id: admin.id, value: 801 };
  const afterRace = await read('hook_workflow');
  expect(afterRace).toMatchObject({
    org_value: winner.value,
    org_version: 2,
    org_changed_by: winner.id,
  });
  // The org row's own time comes back through Postgres, beside the workspace row's.
  expect(
    afterRace.scope === 'workspace' && Date.parse(afterRace.org_changed_at ?? ''),
  ).toBeGreaterThan(0);
  // Env still beats the org.
  expect((await putOrg('api_key', 0, 900, orgOwner.headers)).statusCode).toBe(200);
  expect(await read('api_key')).toMatchObject({ value: 42, source: 'env', org_value: 900 });

  const audit = await h.db
    .selectFrom('audit_events')
    .select(['actor_id', 'target_id', 'summary'])
    .where('action', '=', 'org_setting_changed')
    .orderBy('id')
    .execute();
  expect(audit).toEqual([
    {
      actor_id: orgOwner.id,
      target_id: 'hook_workflow',
      summary: { value: { before: null, after: 900 }, version: 1 },
    },
    {
      actor_id: admin.id,
      target_id: 'hook_ip',
      summary: { value: { before: null, after: 250 }, version: 1 },
    },
    {
      actor_id: winner.id,
      target_id: 'hook_workflow',
      summary: { value: { before: 900, after: winner.value }, version: 2 },
    },
    {
      actor_id: orgOwner.id,
      target_id: 'api_key',
      summary: { value: { before: null, after: 900 }, version: 1 },
    },
  ]);
});

describe('REQ-444 settings history and rollback', () => {
  const history = async (key: string, headers: Record<string, string>) => {
    const res = await h.app.inject({ method: 'GET', url: `${base}/${key}/history`, headers });
    expect(res.statusCode, res.body).toBe(200);
    return SettingHistory.parse(res.json());
  };
  const versionOf = async (key: string, headers: Record<string, string>) => {
    const res = await h.app.inject({ method: 'GET', url: `${base}/${key}`, headers });
    return WorkspaceSetting.parse(res.json()).version;
  };
  const rollback = (
    key: string,
    payload: Record<string, number>,
    headers: Record<string, string>,
  ) => h.app.inject({ method: 'POST', url: `${base}/${key}/rollback`, headers, payload });

  it('REQ-444: history lists each version and a rollback is an audited write', async () => {
    const admin = await signIn('admin');
    const start = await versionOf('api_key', admin.headers);
    expect((await put('api_key', start, 20, admin.headers)).statusCode).toBe(200);
    expect((await put('api_key', start + 1, 30, admin.headers)).statusCode).toBe(200);
    const listed = await history('api_key', admin.headers);
    expect(listed.entries.slice(0, 2).map((e) => [e.version, e.before, e.after])).toEqual([
      [start + 2, 20, 30],
      [start + 1, start === 0 ? null : expect.anything(), 20],
    ]);
    expect(listed.entries[0]).toMatchObject({ actor_type: 'user', actor_id: admin.id });

    const stale = await rollback(
      'api_key',
      { to_version: start + 1, version: start + 1 },
      admin.headers,
    );
    expect(stale.statusCode).toBe(409);
    const missing = await rollback(
      'api_key',
      { to_version: 9_999, version: start + 2 },
      admin.headers,
    );
    expect(missing.statusCode).toBe(404);
    expect(ErrorBody.parse(missing.json()).error.code).toBe('not_found');

    const done = await rollback(
      'api_key',
      { to_version: start + 1, version: start + 2 },
      admin.headers,
    );
    expect(done.statusCode, done.body).toBe(200);
    expect(WorkspaceSetting.parse(done.json())).toMatchObject({
      workspace_value: 20,
      version: start + 3,
      changed_by: admin.id,
    });
    expect((await history('api_key', admin.headers)).entries[0]).toMatchObject({
      version: start + 3,
      before: 30,
      after: 20,
      rollback_to: start + 1,
    });
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_type', '=', 'setting')
      .where('target_id', '=', 'api_key')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({ action: 'setting_changed', summary: { rollback_to: start + 1 } });
  });

  it('REQ-444, REQ-436: a session timeout rolls back under the policy lock, and only for a person', async () => {
    const owner = await signIn('owner', 'owner');
    const idle = 'session_idle_minutes';
    const start = await currentVersion(idle, owner.headers);
    expect((await put(idle, start, 45, owner.headers)).statusCode).toBe(200);
    expect((await put(idle, start + 1, 25, owner.headers)).statusCode).toBe(200);
    const back = await rollback(idle, { to_version: start + 1, version: start + 2 }, owner.headers);
    expect(back.statusCode, back.body).toBe(200);
    expect(WorkspaceSetting.parse(back.json())).toMatchObject({ workspace_value: 45 });
    const scoped = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: owner.headers,
      payload: { name: 'rollback key', scopes: ['settings:manage'] },
    });
    const bearer = { authorization: `Bearer ${CreatedApiKey.parse(scoped.json()).key}` };
    const refused = await rollback(idle, { to_version: start + 2, version: start + 3 }, bearer);
    expect(refused.statusCode).toBe(403);
  });

  it('REQ-444: viewers, unscoped callers and boot keys get no history or rollback', async () => {
    const viewer = await signIn('viewer');
    for (const headers of [viewer.headers, AUTH]) {
      const read = await h.app.inject({ method: 'GET', url: `${base}/api_key/history`, headers });
      expect(read.statusCode).toBe(403);
      expect((await rollback('api_key', { to_version: 1, version: 1 }, headers)).statusCode).toBe(
        403,
      );
    }
    const admin = await signIn('admin');
    const boot = await h.app.inject({
      method: 'GET',
      url: `${base}/profile/history`,
      headers: admin.headers,
    });
    expect(boot.statusCode).toBe(400);
  });

  it('REQ-444: a section rollback restores every key at once, or none when one is refused', async () => {
    const orgOwner = await signIn('admin', 'owner');
    const admin = orgOwner.headers;
    const versions = async () => {
      const list = SettingsList.parse(
        (await h.app.inject({ method: 'GET', url: base, headers: admin })).json(),
      );
      const of = (key: string) => list.find((s) => s.key === key && s.scope === 'workspace');
      const v = (key: string) => {
        const s = of(key);
        return s?.scope === 'workspace' ? s.version : 0;
      };
      return { api_key: v('api_key'), hook_workflow: v('hook_workflow'), hook_ip: v('hook_ip') };
    };
    const before = await versions();
    expect((await put('api_key', before.api_key, 55, admin)).statusCode).toBe(200);
    const cut = (await history('api_key', admin)).entries[0]?.at ?? '';
    expect((await put('api_key', before.api_key + 1, 66, admin)).statusCode).toBe(200);
    expect((await put('hook_workflow', before.hook_workflow, 77, admin)).statusCode).toBe(200);

    // The values just before the cut: api_key's before the 55, hook_workflow's before the 77.
    const apiThen = (await history('api_key', admin)).entries[1]?.before ?? null;
    const workflowThen = (await history('hook_workflow', admin)).entries[0]?.before ?? null;
    const done = await h.app.inject({
      method: 'POST',
      url: `${base}/rollback`,
      headers: admin,
      payload: { section: 'limits', before: cut, versions: await versions() },
    });
    expect(done.statusCode, done.body).toBe(200);
    const restored = WorkspaceSettingsList.parse(done.json());
    const byKey = Object.fromEntries(restored.map((s) => [s.key, s.workspace_value]));
    expect(byKey).toMatchObject({ api_key: apiThen, hook_workflow: workflowThen });
    const latest = (await history('hook_workflow', admin)).entries[0];
    expect(latest).toMatchObject({ before: 77, after: workflowThen, rollback_before: cut });

    // With hook_ip bound by the org after a later workspace change, the whole section is refused.
    // An earlier test may have bound it already, so clear the org value first.
    const orgHookIp = async () =>
      SettingsList.parse(
        (await h.app.inject({ method: 'GET', url: base, headers: admin })).json(),
      ).find((s): s is WorkspaceSetting => s.key === 'hook_ip')?.org_version ?? 0;
    const putOrgHookIp = async (value: number | null) =>
      h.app.inject({
        method: 'PUT',
        url: '/settings/org/hook_ip',
        headers: admin,
        payload: { version: await orgHookIp(), value },
      });
    expect((await putOrgHookIp(null)).statusCode).toBe(200);
    const now = await versions();
    expect((await put('hook_ip', now.hook_ip, 11, admin)).statusCode).toBe(200);
    const atHookIp = (await history('hook_ip', admin)).entries[0]?.at ?? '';
    expect((await put('api_key', now.api_key, 88, admin)).statusCode).toBe(200);
    const bind = await putOrgHookIp(500);
    expect(bind.statusCode, bind.body).toBe(200);
    const refused = await h.app.inject({
      method: 'POST',
      url: `${base}/rollback`,
      headers: admin,
      payload: { section: 'limits', before: atHookIp, versions: await versions() },
    });
    expect(refused.statusCode).toBe(403);
    // api_key would have rolled back too, but nothing landed.
    const after = SettingsList.parse(
      (await h.app.inject({ method: 'GET', url: base, headers: admin })).json(),
    ).find((s): s is WorkspaceSetting => s.key === 'api_key');
    expect(after?.workspace_value).toBe(88);
  });
});

it('REQ-436: a workspace timeout and an inherited org timeout share the policy lock', async () => {
  const { headers } = await signIn('owner', 'owner');
  const idleKey = 'session_idle_minutes';
  const absoluteKey = 'session_absolute_hours';
  expect((await put(idleKey, await currentVersion(idleKey, headers), 30, headers)).statusCode).toBe(
    200,
  );
  expect(
    (await put(absoluteKey, await currentVersion(absoluteKey, headers), null, headers)).statusCode,
  ).toBe(200);
  const idleVersion = await currentVersion(idleKey, headers);
  const writes = await Promise.all([
    put(idleKey, idleVersion, 90, headers),
    h.app.inject({
      method: 'PUT',
      url: `/settings/org/${absoluteKey}`,
      headers,
      payload: { version: 0, value: 1 },
    }),
  ]);
  expect(writes.map((response) => response.statusCode).sort()).toEqual([200, 400]);
  const list = await h.app.inject({ url: base, headers });
  expect(list.statusCode).toBe(200);
  const settings = SettingsList.parse(list.json());
  const idle = settings.find((setting) => setting.key === idleKey);
  const absolute = settings.find((setting) => setting.key === absoluteKey);
  expect(idle).toMatchObject({ value: writes[0].statusCode === 200 ? 90 : 30 });
  expect(absolute).toMatchObject(
    writes[1].statusCode === 200 ? { value: 1, source: 'org' } : { value: 12, source: 'default' },
  );
});
