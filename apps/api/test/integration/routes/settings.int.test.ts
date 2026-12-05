import { afterAll, beforeAll, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  CreatedApiKey,
  ErrorBody,
  SessionView,
  Setting,
  SettingsList,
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
