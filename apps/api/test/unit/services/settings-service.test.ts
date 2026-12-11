import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { RelayProfile, RuntimeSettingKey } from '@relay/contract';
import type {
  AuditEventRecord,
  AuditFilter,
  AuditReadRepository,
  NewAuditEvent,
  SettingsRepository,
  StoredSetting,
} from '@relay/db';
import { createMemoryCache } from '../../../src/adapters/memory-cache.js';
import type { Actor } from '../../../src/lib/permissions.js';
import {
  createSettingsService,
  SETTING_HISTORY_MAX,
  startupSweepLimits,
} from '../../../src/services/settings-service.js';

const admin: Actor = {
  kind: 'session',
  userId: 'admin',
  sessionId: 'session',
  workspaceId: 'home',
  role: 'admin',
  grants: new Map(),
  caps: new Map(),
};
const log = pino({ level: 'silent' });
const trail = { requestId: 'request', traceId: null };

function versioned(rows: Map<string, StoredSetting>) {
  return (key: string, version: number, value: StoredSetting['value'], actor: string) => {
    const before = rows.get(key);
    if ((before?.version ?? 0) !== version) return Promise.resolve(undefined);
    const after = { key, version: version + 1, value, changed_by: actor, changed_at: new Date() };
    rows.set(key, after);
    return Promise.resolve({ before, after });
  };
}

function fixture(
  profile: RelayProfile = 'production',
  overrides = {},
  workspaceId: string | (() => string) = 'home',
) {
  const rows = new Map<string, StoredSetting>();
  const orgRows = new Map<string, StoredSetting>();
  const orgAdmins = new Set(['admin']);
  const list = vi.fn(() => Promise.resolve([...rows.values()]));
  // The audit trail the history reads: one event per append, a second apart from 2026-01-01.
  const events: AuditEventRecord[] = [];
  const append = vi.fn((e: NewAuditEvent) => {
    const at = new Date(Date.UTC(2026, 0, 1) + events.length * 1_000).toISOString();
    events.push({
      ...e,
      id: String(events.length + 1),
      occurredAt: `${at.slice(0, 23)}000Z`,
      sealed: false,
    });
    return Promise.resolve();
  });
  const matches = (f: AuditFilter, e: AuditEventRecord) =>
    (f.targetType === undefined || e.targetType === f.targetType) &&
    (f.targetId === undefined || e.targetId === f.targetId) &&
    (f.action === undefined || e.action === f.action) &&
    (f.from === undefined || e.occurredAt >= f.from) &&
    (f.to === undefined || e.occurredAt < f.to);
  const auditRead: Pick<AuditReadRepository, 'page'> = {
    page: (filter, limit) => {
      const hits = events.filter((e) => matches(filter, e)).reverse();
      const page = hits.slice(0, limit);
      const last = page.at(-1);
      return Promise.resolve({
        events: page,
        next:
          hits.length > limit && last !== undefined
            ? { occurredAt: last.occurredAt, id: last.id }
            : null,
      });
    },
  };
  const deleteExpiredForPolicy = vi.fn(async () => {});
  const putOrg = versioned(orgRows);
  const settings: Omit<SettingsRepository, 'lockSessionPolicy'> = {
    list,
    async listLevels() {
      return { workspace: await list(), org: [...orgRows.values()] };
    },
    get: (key) => Promise.resolve(rows.get(key)),
    put: versioned(rows),
    listOrg: () => Promise.resolve([...orgRows.values()]),
    orgAdminOf: (userId) => Promise.resolve(orgAdmins.has(userId) ? 'org_home' : undefined),
    putOrg: (_orgId, key, version, value, actor) => putOrg(key, version, value, actor),
  };
  let time = 0;
  let lockHeld = Promise.resolve();
  const service = createSettingsService({
    profile,
    workspaceId,
    env: { overrides, profileFromEnv: true },
    windowSeconds: 60,
    limits: { rateLimitsOn: true, admissionOn: true, maxReadyJobs: 10_000, maxBodyBytes: 1 },
    cache: createMemoryCache({ now: () => time }),
    uow: {
      async transaction(fn) {
        let releaseLock = () => {};
        let held = false;
        const lock = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        try {
          return await fn({
            settings: {
              ...settings,
              // Like pg_advisory_xact_lock: taking it again in the same transaction doesn't wait.
              async lockSessionPolicy() {
                if (held) return 'org_home';
                held = true;
                const previous = lockHeld;
                lockHeld = lock;
                await previous;
                return 'org_home';
              },
            },
            audit: { append },
            auditRead,
            sessions: { deleteExpiredForPolicy },
          });
        } finally {
          releaseLock();
        }
      },
    },
  });
  return {
    service,
    rows,
    orgRows,
    orgAdmins,
    append,
    events,
    list,
    deleteExpiredForPolicy,
    putLimit: (key: RuntimeSettingKey, version: number, value: number | null) =>
      service.put(key, { version, value }, admin, log, trail),
    advance(ms: number) {
      time += ms;
    },
    put: (version: number, value: unknown) =>
      service.put('api_key', { version, value }, admin, log, trail),
    putOrg: (key: RuntimeSettingKey, version: number, value: unknown, actor: Actor = admin) =>
      service.putOrg(key, { version, value }, actor, log, trail),
  };
}

describe('runtime settings', () => {
  it('REQ-711: the settings cache is keyed by the workspace read at each call', async () => {
    let ws = 'ws_a';
    const f = fixture('production', {}, () => ws);
    await f.service.runtime('session_idle_minutes');
    await f.service.runtime('session_idle_minutes');
    expect(f.list).toHaveBeenCalledTimes(1);
    // Another request's workspace must not be answered from the first one's cache.
    ws = 'ws_b';
    await f.service.runtime('session_idle_minutes');
    expect(f.list).toHaveBeenCalledTimes(2);
  });

  it('REQ-436: validates inherited limits on org writes and when a workspace clears its override', async () => {
    const f = fixture();
    await expect(f.putLimit('session_idle_minutes', 0, 90)).resolves.toMatchObject({ ok: true });
    await expect(f.putOrg('session_absolute_hours', 0, 1)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });

    await expect(f.putLimit('session_idle_minutes', 1, 30)).resolves.toMatchObject({ ok: true });
    await expect(f.putOrg('session_absolute_hours', 0, 1)).resolves.toMatchObject({
      ok: true,
      value: { value: 1, source: 'org' },
    });
    await expect(f.service.sessionLimits()).resolves.toEqual({
      idleSeconds: 1_800,
      absoluteSeconds: 3_600,
    });
    expect(f.deleteExpiredForPolicy).toHaveBeenLastCalledWith(
      { level: 'org', orgId: 'org_home' },
      1_800,
      3_600,
    );

    await expect(f.putLimit('session_absolute_hours', 0, 2)).resolves.toMatchObject({ ok: true });
    await expect(f.putLimit('session_idle_minutes', 2, 90)).resolves.toMatchObject({ ok: true });
    await expect(f.putLimit('session_absolute_hours', 1, null)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(f.rows.get('session_absolute_hours')?.value).toBe(2);
  });

  it('REQ-436: org and workspace writes share the lock for the effective pair', async () => {
    const f = fixture();
    const results = await Promise.all([
      f.putLimit('session_idle_minutes', 0, 90),
      f.putOrg('session_absolute_hours', 0, 1),
    ]);
    expect(results.map((result) => (result.ok ? 'ok' : result.error.code)).sort()).toEqual([
      'invalid_request',
      'ok',
    ]);
    expect(f.append).toHaveBeenCalledTimes(1);
  });

  it('REQ-436: an inherited admin TOTP policy binds the workspace', async () => {
    const f = fixture();
    await expect(f.putOrg('require_totp_for_admins', 0, 1)).resolves.toMatchObject({ ok: true });
    await expect(f.putLimit('require_totp_for_admins', 0, 0)).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    await expect(f.service.runtime('require_totp_for_admins')).resolves.toMatchObject({
      value: 1,
      source: 'org',
      readonly: true,
    });
  });

  it('REQ-436: validates both effective limits against defaults, stored values and overrides', async () => {
    const f = fixture('production', { session_idle_minutes: 90 });
    await expect(f.putLimit('session_absolute_hours', 0, 1)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(f.rows.size).toBe(0);
    expect(f.append).not.toHaveBeenCalled();
    await expect(f.putLimit('session_absolute_hours', 0, 2)).resolves.toMatchObject({ ok: true });
    await expect(f.putLimit('session_idle_minutes', 0, 180)).resolves.toMatchObject({
      ok: true,
      value: { value: 90, source: 'env' },
    });

    const defaults = fixture();
    await expect(defaults.putLimit('session_idle_minutes', 0, 721)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    await defaults.putLimit('session_absolute_hours', 0, 1);
    await expect(defaults.putLimit('session_idle_minutes', 0, 61)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    await expect(defaults.putLimit('session_idle_minutes', 0, 60)).resolves.toMatchObject({
      ok: true,
    });
  });

  it('REQ-436: the startup sweep uses environment limits only, an unset one at its maximum', () => {
    expect(startupSweepLimits({ overrides: {}, profileFromEnv: true })).toBeNull();
    expect(startupSweepLimits({ overrides: { api_key: 5 }, profileFromEnv: true })).toBeNull();
    expect(
      startupSweepLimits({ overrides: { session_absolute_hours: 2 }, profileFromEnv: true }),
    ).toEqual({ idleSeconds: 1_440 * 60, absoluteSeconds: 7_200 });
    expect(
      startupSweepLimits({ overrides: { session_idle_minutes: 15 }, profileFromEnv: true }),
    ).toEqual({ idleSeconds: 900, absoluteSeconds: 720 * 3_600 });
  });

  it('REQ-436: concurrent edits of the two limits cannot both commit an invalid pair', async () => {
    const f = fixture();
    await f.service.runtime('session_idle_minutes');
    const results = await Promise.all([
      f.putLimit('session_idle_minutes', 0, 90),
      f.putLimit('session_absolute_hours', 0, 1),
    ]);
    expect(results.map((result) => (result.ok ? 'ok' : result.error.code)).sort()).toEqual([
      'invalid_request',
      'ok',
    ]);
    expect(f.rows.size).toBe(1);
    expect(f.append).toHaveBeenCalledTimes(1);
  });

  it('REQ-436: expires sessions against the stricter limits before a policy change commits', async () => {
    const f = fixture();
    await f.putLimit('session_absolute_hours', 0, 1);
    await f.putLimit('session_absolute_hours', 1, 12);
    await f.putLimit('session_idle_minutes', 0, 5);
    await f.putLimit('session_idle_minutes', 1, 30);
    const home = { level: 'workspace', workspaceId: 'home' };
    expect(f.deleteExpiredForPolicy.mock.calls).toEqual([
      [home, 1_800, 3_600],
      [home, 1_800, 3_600],
      [home, 300, 43_200],
      [home, 300, 43_200],
    ]);
    expect(f.deleteExpiredForPolicy.mock.invocationCallOrder).toHaveLength(4);
    for (const [index, order] of f.deleteExpiredForPolicy.mock.invocationCallOrder.entries()) {
      expect(order).toBeGreaterThan(f.append.mock.invocationCallOrder[index] ?? Infinity);
    }
  });

  it('REQ-446: records the API key as the editor and audit actor', async () => {
    const f = fixture();
    const key = {
      kind: 'api_key',
      keyId: 'key_settings',
      workspaceId: 'home',
      scopes: ['settings:manage'],
    } as const;
    const body = { version: 0, value: 20 };
    expect(f.service.allows({ ...key, workspaceId: 'away' })).toBe(false);
    await expect(f.service.put('api_key', body, key, log, trail)).resolves.toMatchObject({
      ok: true,
      value: { changed_by: key.keyId, version: 1 },
    });
    expect(f.append).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: key.keyId, actorType: 'api_key', channel: 'api' }),
    );
  });

  it('REQ-430: resolves env, stored values and defaults and shows boot settings as read-only', async () => {
    const f = fixture('production', { api_key: 42 });
    await expect(f.put(0, 20)).resolves.toMatchObject({
      ok: true,
      value: { value: 42, source: 'env', version: 1, changed_by: 'admin' },
    });
    await expect(f.service.list()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'api_key', value: 42, source: 'env', version: 1 }),
        expect.objectContaining({ key: 'hook_ip', value: 300, source: 'default', version: 0 }),
        expect.objectContaining({
          key: 'profile',
          value: 'production',
          source: 'env',
          readonly: true,
        }),
        expect.objectContaining({
          key: 'rate_window_seconds',
          value: 60,
          source: 'default',
          readonly: true,
        }),
      ]),
    );
    expect(f.rows.get('api_key')?.value).toBe(20);
    expect(f.append).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'admin',
        summary: { value: { before: null, after: 20 }, version: 1 },
      }),
    );
    // A rejected payload never enters the audit or database.
    await expect(f.put(1, 'secret')).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(f.append).toHaveBeenCalledTimes(1);
  });

  it('REQ-430: bypasses the cache on writes, refreshes after commit and audits the stored diff', async () => {
    const f = fixture();
    await expect(f.service.runtime('api_key')).resolves.toMatchObject({
      source: 'default',
      version: 0,
    });
    await f.service.runtime('hook_ip');
    expect(f.list).toHaveBeenCalledTimes(1);
    await expect(f.put(0, 20)).resolves.toMatchObject({ ok: true });
    await expect(f.service.runtime('api_key')).resolves.toMatchObject({
      value: 20,
      source: 'workspace',
      version: 1,
    });
    await expect(f.put(0, 2)).resolves.toMatchObject({
      ok: false,
      error: { code: 'revision_conflict' },
    });
    await expect(f.put(1, 15)).resolves.toMatchObject({ ok: true, value: { version: 2 } });
    expect(f.append).toHaveBeenCalledTimes(2);
    expect(f.append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        summary: { value: { before: 20, after: 15 }, version: 2 },
      }),
    );
  });

  it('REQ-430: falls back for an invalid quota and exposes its version for repair', async () => {
    const f = fixture();
    const changedAt = new Date();
    f.rows.set('api_key', {
      key: 'api_key',
      value: 'private',
      version: 1,
      changed_by: 'another',
      changed_at: changedAt,
    });
    const fallback = {
      key: 'api_key',
      value: 600,
      source: 'default',
      version: 1,
      changed_by: 'another',
      changed_at: changedAt.toISOString(),
    };
    await expect(f.service.runtime('api_key')).resolves.toMatchObject(fallback);
    await expect(f.service.list()).resolves.toContainEqual(expect.objectContaining(fallback));
    const setting = await f.service.get('api_key');
    expect(setting).toMatchObject(fallback);
    if (setting.scope !== 'workspace') throw new Error('Expected a workspace setting');
    await expect(f.put(setting.version, 50)).resolves.toMatchObject({ ok: true });
    expect(f.append).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: { value: { before: null, after: 50 }, version: 2 },
      }),
    );
  });

  it('REQ-430: returns the latest version after a conflict while the limiter cache expires normally', async () => {
    const f = fixture();
    await f.put(0, 20);
    await expect(f.service.runtime('api_key')).resolves.toMatchObject({ value: 20, version: 1 });
    f.rows.set('api_key', {
      key: 'api_key',
      value: 50,
      version: 2,
      changed_by: 'another',
      changed_at: new Date(),
    });
    await expect(f.put(1, 15)).resolves.toMatchObject({
      ok: false,
      error: { code: 'revision_conflict' },
    });
    const current = { key: 'api_key', value: 50, source: 'workspace', version: 2 };
    const setting = await f.service.get('api_key');
    expect(setting).toMatchObject(current);
    await expect(f.service.list()).resolves.toContainEqual(expect.objectContaining(current));
    await expect(f.service.runtime('api_key')).resolves.toMatchObject({ value: 20, version: 1 });
    f.advance(5_000);
    await expect(f.service.runtime('api_key')).resolves.toMatchObject(current);
    if (setting.scope !== 'workspace') throw new Error('Expected a workspace setting');
    await expect(f.put(setting.version, 15)).resolves.toMatchObject({
      ok: true,
      value: { version: 3 },
    });
  });

  it('REQ-430: forbids boot, graded, demo token, viewer and cross-workspace writes', async () => {
    const f = fixture();
    const body = { version: 0, value: 20 };
    for (const actor of [
      { ...admin, role: 'viewer' },
      { ...admin, workspaceId: 'away' },
      { kind: 'demo_token' },
    ] as const) {
      await expect(f.service.put('api_key', body, actor, log, trail)).resolves.toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      });
    }
    await expect(f.service.put('profile', body, admin, log, trail)).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    const graded = fixture('graded');
    await expect(graded.put(0, 20)).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(f.rows.size + graded.rows.size).toBe(0);
    expect(f.append).not.toHaveBeenCalled();
    expect(graded.append).not.toHaveBeenCalled();
  });

  it('REQ-450: a workspace inherits the org value, overrides it where allowed and clears back to it', async () => {
    const f = fixture();
    const first = await f.putOrg('api_key', 0, 900);
    expect(first).toMatchObject({
      ok: true,
      value: {
        value: 900,
        source: 'org',
        org_value: 900,
        org_version: 1,
        version: 0,
        org_changed_by: 'admin',
        changed_by: null,
      },
    });
    // The org row's own time, not the workspace row's (which doesn't exist yet).
    expect(first.ok && first.value.org_changed_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(f.append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'org_setting_changed',
        summary: { value: { before: null, after: 900 }, version: 1 },
      }),
    );
    await expect(f.put(0, 50)).resolves.toMatchObject({
      ok: true,
      value: { value: 50, source: 'workspace', workspace_value: 50, org_value: 900 },
    });
    await expect(f.put(1, null)).resolves.toMatchObject({
      ok: true,
      value: { value: 900, source: 'org', workspace_value: null, version: 2 },
    });
    expect(f.append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'setting_changed',
        summary: { value: { before: 50, after: null }, version: 2 },
      }),
    );
    await expect(f.putOrg('api_key', 1, null)).resolves.toMatchObject({
      ok: true,
      value: { value: 600, source: 'default', org_value: null, org_version: 2 },
    });
  });

  it('REQ-450: an org value binds a setting a workspace may not override', async () => {
    const f = fixture();
    const put = (version: number, value: number) =>
      f.service.put('hook_ip', { version, value }, admin, log, trail);
    // With no org value a workspace may fill it in.
    await expect(put(0, 100)).resolves.toMatchObject({
      ok: true,
      value: { source: 'workspace', readonly: false, workspace_override: false },
    });
    await expect(f.putOrg('hook_ip', 0, 200)).resolves.toMatchObject({
      ok: true,
      value: { value: 200, source: 'org', readonly: true, workspace_value: 100 },
    });
    await expect(put(1, 150)).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(f.rows.get('hook_ip')?.value).toBe(100);
    await expect(f.service.runtime('hook_ip')).resolves.toMatchObject({
      value: 200,
      source: 'org',
    });
    // Env still wins over a binding org value.
    const env = fixture('production', { hook_ip: 7 });
    await env.putOrg('hook_ip', 0, 200);
    await expect(env.service.runtime('hook_ip')).resolves.toMatchObject({
      value: 7,
      source: 'env',
    });
  });

  it('REQ-450: only an org owner or admin session sets org values, never a key or graded', async () => {
    const f = fixture();
    const key = {
      kind: 'api_key',
      keyId: 'key_settings',
      workspaceId: 'home',
      scopes: ['settings:manage'],
    } as const;
    for (const actor of [key, { kind: 'demo_token' } as const, { ...admin, userId: 'member' }]) {
      await expect(f.putOrg('api_key', 0, 900, actor)).resolves.toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      });
    }
    await expect(f.putOrg('api_key', 0, 0)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    const graded = fixture('graded');
    await expect(graded.putOrg('api_key', 0, 900)).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(f.orgRows.size + graded.orgRows.size).toBe(0);
    expect(f.append).not.toHaveBeenCalled();
    await expect(f.putOrg('api_key', 0, 900)).resolves.toMatchObject({ ok: true });
    await expect(f.putOrg('api_key', 0, 901)).resolves.toMatchObject({
      ok: false,
      error: { code: 'revision_conflict' },
    });
  });
});

describe('settings history and rollback', () => {
  const rollback = (f: ReturnType<typeof fixture>, body: unknown, actor: Actor = admin) =>
    f.service.rollback('api_key', body, actor, log, trail);

  it('REQ-444: lists versions newest first with before, after and the actor', async () => {
    const f = fixture();
    await f.put(0, 20);
    await f.put(1, 30);
    await f.put(2, null);
    await f.service.putOrg('api_key', { version: 0, value: 99 }, admin, log, trail);
    const history = await f.service.history('api_key');
    expect(history.truncated).toBe(false);
    // The org write is its own level's history, not this one.
    expect(history.entries.map((e) => [e.version, e.before, e.after])).toEqual([
      [3, 30, null],
      [2, 20, 30],
      [1, null, 20],
    ]);
    expect(history.entries[0]).toMatchObject({
      actor_type: 'user',
      actor_id: 'admin',
      rollback_to: null,
      rollback_before: null,
    });
    await expect(f.service.history('hook_ip')).resolves.toEqual({
      key: 'hook_ip',
      entries: [],
      truncated: false,
    });
  });

  it('REQ-444: caps history at the page limit and says it is truncated', async () => {
    const f = fixture();
    for (let v = 0; v < SETTING_HISTORY_MAX + 1; v += 1) await f.put(v, v + 1);
    const history = await f.service.history('api_key');
    expect(history.entries).toHaveLength(SETTING_HISTORY_MAX);
    expect(history.truncated).toBe(true);
  });

  it('REQ-444: rolls one setting back to an earlier version as an audited write', async () => {
    const f = fixture();
    await f.put(0, 20);
    await f.put(1, 30);
    await expect(rollback(f, { to_version: 1, version: 2 })).resolves.toMatchObject({
      ok: true,
      value: { value: 20, source: 'workspace', version: 3 },
    });
    expect(f.append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'setting_changed',
        targetId: 'api_key',
        summary: { value: { before: 30, after: 20 }, version: 3, rollback_to: 1 },
      }),
    );
    expect((await f.service.history('api_key')).entries[0]).toMatchObject({
      version: 3,
      rollback_to: 1,
    });
  });

  it('REQ-444: a rollback to a cleared version clears, and to the current value writes nothing', async () => {
    const f = fixture();
    await f.put(0, 20);
    await f.put(1, null);
    await f.put(2, 40);
    await expect(rollback(f, { to_version: 2, version: 3 })).resolves.toMatchObject({
      ok: true,
      value: { value: 600, source: 'default', workspace_value: null, version: 4 },
    });
    const writes = f.append.mock.calls.length;
    await expect(rollback(f, { to_version: 2, version: 4 })).resolves.toMatchObject({
      ok: true,
      value: { version: 4 },
    });
    expect(f.append.mock.calls.length).toBe(writes);
  });

  it('REQ-444: refuses a stale version, an unknown version, a bad body and anyone who cannot write', async () => {
    const f = fixture();
    await f.put(0, 20);
    await f.put(1, 30);
    await expect(rollback(f, { to_version: 1, version: 1 })).resolves.toMatchObject({
      ok: false,
      error: { code: 'revision_conflict' },
    });
    await expect(rollback(f, { to_version: 9, version: 2 })).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    await expect(rollback(f, { to_version: 0, version: 2 })).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    const viewer: Actor = { ...admin, role: 'viewer' };
    await expect(rollback(f, { to_version: 1, version: 2 }, viewer)).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    const graded = fixture('graded');
    await expect(rollback(graded, { to_version: 1, version: 0 })).resolves.toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(f.rows.get('api_key')?.value).toBe(30);
  });

  it("REQ-444: refuses to roll back to a value outside today's bounds", async () => {
    const f = fixture();
    await f.put(0, 20);
    const first = f.events[0];
    if (first === undefined) throw new Error('no audit event');
    // A version written under older, wider bounds.
    f.events[0] = { ...first, summary: { value: { before: null, after: 2_000_000 }, version: 1 } };
    await expect(rollback(f, { to_version: 1, version: 1 })).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('REQ-444: refuses to roll back a value the org binds', async () => {
    const f = fixture();
    await f.service.put('hook_ip', { version: 0, value: 50 }, admin, log, trail);
    await f.service.put('hook_ip', { version: 1, value: 60 }, admin, log, trail);
    await f.putOrg('hook_ip', 0, 70);
    await expect(
      f.service.rollback('hook_ip', { to_version: 1, version: 2 }, admin, log, trail),
    ).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('REQ-444: puts every runtime setting back to its value before a time', async () => {
    const f = fixture();
    await f.put(0, 20); // 00:00:00
    await f.service.put('hook_workflow', { version: 0, value: 5 }, admin, log, trail); // :01
    const cut = f.events[1]?.occurredAt ?? '';
    await f.put(1, 30); // :02
    await f.service.put('hook_workflow', { version: 1, value: 6 }, admin, log, trail); // :03
    await f.service.put('hook_ip', { version: 0, value: 7 }, admin, log, trail); // :04
    const result = await f.service.rollbackSection(
      { section: 'limits', before: cut, versions: { api_key: 2, hook_workflow: 2, hook_ip: 1 } },
      admin,
      log,
      trail,
    );
    expect(result).toMatchObject({ ok: true });
    const values = result.ok ? Object.fromEntries(result.value.map((s) => [s.key, s.value])) : {};
    // hook_workflow's first change was at the cut itself, so it goes back to unset.
    expect(values).toEqual({ hook_ip: 300, hook_workflow: 600, api_key: 20 });
    expect(f.events.at(-1)?.summary).toMatchObject({ rollback_before: cut });
    // Three keys changed; nothing to do writes nothing.
    expect(f.append).toHaveBeenCalledTimes(8);
    const again = await f.service.rollbackSection(
      { section: 'limits', before: cut, versions: { api_key: 3, hook_workflow: 3, hook_ip: 2 } },
      admin,
      log,
      trail,
    );
    expect(again.ok).toBe(true);
    expect(f.append).toHaveBeenCalledTimes(8);
  });

  it('REQ-444: a section rollback refuses a time older than the kept history instead of guessing', async () => {
    const f = fixture();
    await f.put(0, 20);
    await f.put(1, 30);
    await f.put(2, 40);
    const cut = f.events[1]?.occurredAt ?? '';
    // Retention dropped the two oldest rows; version 3 alone can't say what applied at the cut.
    f.events.splice(0, 2);
    const versions = { api_key: 3, hook_workflow: 0, hook_ip: 0 };
    await expect(
      f.service.rollbackSection(
        { section: 'limits', before: '2025-01-01T00:00:00Z', versions },
        admin,
        log,
        trail,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'range_too_large' } });
    await expect(
      f.service.rollbackSection({ section: 'limits', before: cut, versions }, admin, log, trail),
    ).resolves.toMatchObject({ ok: false, error: { code: 'range_too_large' } });
    expect(f.rows.get('api_key')?.value).toBe(40);
  });

  it('REQ-444: a section rollback refuses stale versions, a bad body and too much history', async () => {
    const f = fixture();
    const before = '2025-12-31T00:00:00.000000Z';
    const versions = { api_key: 0, hook_workflow: 0, hook_ip: 0 };
    await f.put(0, 20);
    await expect(
      f.service.rollbackSection({ section: 'limits', before, versions }, admin, log, trail),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'revision_conflict' },
    });
    await expect(
      f.service.rollbackSection(
        { section: 'limits', before, versions: { api_key: 1 } },
        admin,
        log,
        trail,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    for (let v = 1; v <= SETTING_HISTORY_MAX; v += 1) await f.put(v, v + 20);
    await expect(
      f.service.rollbackSection(
        { section: 'limits', before, versions: { ...versions, api_key: SETTING_HISTORY_MAX + 1 } },
        admin,
        log,
        trail,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'range_too_large' } });
    await expect(
      f.service.rollbackSection(
        { section: 'limits', before, versions },
        { ...admin, role: 'viewer' },
        log,
        trail,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('REQ-444, REQ-436: a session-policy rollback keeps the policy lock, limit check and expiry cleanup', async () => {
    const f = fixture();
    await f.putLimit('session_idle_minutes', 0, 90);
    await f.putLimit('session_idle_minutes', 1, 20);
    f.deleteExpiredForPolicy.mockClear();
    // Back to 90 minutes: looser, so sessions are cleaned at the tighter of the two (20).
    await expect(
      f.service.rollback('session_idle_minutes', { to_version: 1, version: 2 }, admin, log, trail),
    ).resolves.toMatchObject({ ok: true, value: { value: 90, version: 3 } });
    expect(f.deleteExpiredForPolicy).toHaveBeenCalledWith(
      { level: 'workspace', workspaceId: 'home' },
      1_200,
      43_200,
    );
    // A rollback that breaks the idle-under-absolute rule is refused like a PUT.
    await expect(f.putLimit('session_idle_minutes', 3, 60)).resolves.toMatchObject({ ok: true });
    await expect(f.putLimit('session_absolute_hours', 0, 1)).resolves.toMatchObject({ ok: true });
    await expect(
      f.service.rollback('session_idle_minutes', { to_version: 1, version: 4 }, admin, log, trail),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(f.rows.get('session_idle_minutes')?.value).toBe(60);
    // Session policy is a person's call: a key may not roll it back, alone or with its section.
    const key = {
      kind: 'api_key',
      keyId: 'key_settings',
      workspaceId: 'home',
      scopes: ['settings:manage'],
    } as const;
    await expect(
      f.service.rollback('session_idle_minutes', { to_version: 1, version: 4 }, key, log, trail),
    ).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const versions = {
      session_idle_minutes: 4,
      session_absolute_hours: 1,
      require_totp_for_admins: 0,
      publish_requires_review: 0,
    };
    const before = '2025-01-01T00:00:00Z';
    await expect(
      f.service.rollbackSection({ section: 'security', before, versions }, key, log, trail),
    ).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } });
    await expect(
      f.service.rollbackSection(
        { section: 'security', before, versions: { session_idle_minutes: 4 } },
        admin,
        log,
        trail,
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    // Before any change: every security value goes back to unset, as one section.
    const restored = await f.service.rollbackSection(
      { section: 'security', before, versions },
      admin,
      log,
      trail,
    );
    expect(restored).toMatchObject({ ok: true });
    expect(restored.ok ? restored.value.map((s) => [s.key, s.source]) : []).toEqual([
      ['session_idle_minutes', 'default'],
      ['session_absolute_hours', 'default'],
      ['require_totp_for_admins', 'default'],
      ['publish_requires_review', 'default'],
    ]);
  });

  it('REQ-444, REQ-436: a security rollback checks the final session pair once, not each step', async () => {
    const f = fixture();
    await f.putLimit('session_idle_minutes', 0, 600);
    await f.putLimit('session_idle_minutes', 1, 30);
    const cut = f.events.at(-1)?.occurredAt ?? '';
    await f.putLimit('session_absolute_hours', 0, 1);
    f.deleteExpiredForPolicy.mockClear();
    // Idle goes back first; (600 min, 1 h) halfway would break the rule, (600 min, 12 h) does not.
    const restored = await f.service.rollbackSection(
      {
        section: 'security',
        before: cut,
        versions: {
          session_idle_minutes: 2,
          session_absolute_hours: 1,
          require_totp_for_admins: 0,
          publish_requires_review: 0,
        },
      },
      admin,
      log,
      trail,
    );
    expect(restored).toMatchObject({ ok: true });
    expect(restored.ok ? restored.value.map((s) => [s.key, s.value]) : []).toEqual([
      ['session_idle_minutes', 600],
      ['session_absolute_hours', 12],
      ['require_totp_for_admins', 0],
      ['publish_requires_review', 0],
    ]);
    // One cleanup at the tighter of before (30 min, 1 h) and after (600 min, 12 h).
    expect(f.deleteExpiredForPolicy).toHaveBeenCalledOnce();
    expect(f.deleteExpiredForPolicy).toHaveBeenCalledWith(
      { level: 'workspace', workspaceId: 'home' },
      1_800,
      3_600,
    );
  });
});
