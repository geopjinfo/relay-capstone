import { afterAll, beforeAll, expect, it } from 'vitest';
import { sql } from 'kysely';
import { SessionView, Setting, SettingsList } from '@relay/contract';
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

async function signIn(role: WorkspaceRole, suffix = '') {
  const password = 'correct horse battery staple';
  const email = `settings-${role}${suffix}@example.com`;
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
    orgRole: 'member',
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
const put = (key: string, version: number, value: number, headers: Record<string, string>) =>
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
    source: 'database',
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
  const next = await signIn('viewer', '-policy');
  const session = SessionView.parse((await get('/auth/session', next.headers)).json());
  expect(session.idle_timeout_seconds).toBe(300);
  expect(Date.parse(session.expires_at) - Date.parse(session.created_at)).toBeCloseTo(
    3_600_000,
    -3,
  );
});

it('REQ-436: startup validates the idle override against the stored absolute limit', async () => {
  const owner = await signIn('owner', '-restart');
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
  const { headers } = await signIn('owner', '-concurrent');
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
  const { headers } = await signIn('owner', '-raise');
  const key = 'session_absolute_hours';
  const change = async (hours: number) =>
    put(key, await currentVersion(key, headers), hours, headers);
  expect((await change(12)).statusCode).toBe(200);
  const viewer = await signIn('viewer', '-expired-before-raise');
  expect((await change(2)).statusCode).toBe(200);
  await sql`UPDATE sessions SET created_at = now() - interval '3 hours'
    WHERE user_id = ${viewer.id}`.execute(h.db);
  expect((await change(4)).statusCode).toBe(200);
  const response = await h.app.inject({ url: '/auth/session', headers: viewer.headers });
  expect(response.statusCode).toBe(401);
});
