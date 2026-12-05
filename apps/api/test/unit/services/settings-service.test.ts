import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { RelayProfile } from '@relay/contract';
import type { SettingsRepository, StoredSetting } from '@relay/db';
import { createMemoryCache } from '../../../src/adapters/memory-cache.js';
import type { Actor } from '../../../src/lib/permissions.js';
import { createSettingsService } from '../../../src/services/settings-service.js';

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

function fixture(profile: RelayProfile = 'production', overrides = {}) {
  const rows = new Map<string, StoredSetting>();
  const orgRows = new Map<string, StoredSetting>();
  const orgAdmins = new Set(['admin']);
  const list = vi.fn(() => Promise.resolve([...rows.values()]));
  const append = vi.fn(async () => {});
  const putOrg = versioned(orgRows);
  const settings: SettingsRepository = {
    list,
    get: (key) => Promise.resolve(rows.get(key)),
    put: versioned(rows),
    listOrg: () => Promise.resolve([...orgRows.values()]),
    orgAdminOf: (userId) => Promise.resolve(orgAdmins.has(userId) ? 'org_home' : undefined),
    putOrg: (_orgId, key, version, value, actor) => putOrg(key, version, value, actor),
  };
  let time = 0;
  const service = createSettingsService({
    profile,
    workspaceId: 'home',
    env: { overrides, profileFromEnv: true },
    windowSeconds: 60,
    cache: createMemoryCache({ now: () => time }),
    uow: { transaction: (fn) => fn({ settings, audit: { append } }) },
  });
  return {
    service,
    rows,
    orgRows,
    orgAdmins,
    append,
    list,
    advance(ms: number) {
      time += ms;
    },
    put: (version: number, value: unknown) =>
      service.put('api_key', { version, value }, admin, log, trail),
    putOrg: (key: 'api_key' | 'hook_ip', version: number, value: unknown, actor: Actor = admin) =>
      service.putOrg(key, { version, value }, actor, log, trail),
  };
}

describe('runtime settings', () => {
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
