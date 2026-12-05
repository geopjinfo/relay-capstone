import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { RelayProfile, RuntimeSettingKey } from '@relay/contract';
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
};
const log = pino({ level: 'silent' });
const trail = { requestId: 'request', traceId: null };

function fixture(profile: RelayProfile = 'production', overrides = {}) {
  const rows = new Map<string, StoredSetting>();
  const list = vi.fn(() => Promise.resolve([...rows.values()]));
  const append = vi.fn(async () => {});
  const deleteExpiredForPolicy = vi.fn(async () => {});
  const settings: Pick<SettingsRepository, 'list' | 'put'> = {
    list,
    put(key, version, value, actor) {
      const before = rows.get(key);
      if ((before?.version ?? 0) !== version) return Promise.resolve(undefined);
      const after = { key, version: version + 1, value, changed_by: actor, changed_at: new Date() };
      rows.set(key, after);
      return Promise.resolve({ before, after });
    },
  };
  let time = 0;
  let lockHeld = Promise.resolve();
  const service = createSettingsService({
    profile,
    workspaceId: 'home',
    env: { overrides, profileFromEnv: true },
    windowSeconds: 60,
    cache: createMemoryCache({ now: () => time }),
    uow: {
      async transaction(fn) {
        let releaseLock = () => {};
        const lock = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        try {
          return await fn({
            settings: {
              ...settings,
              async lockSessionPolicy() {
                const previous = lockHeld;
                lockHeld = lock;
                await previous;
              },
            },
            audit: { append },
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
    append,
    list,
    deleteExpiredForPolicy,
    putLimit: (key: RuntimeSettingKey, version: number, value: number) =>
      service.put(key, { version, value }, admin, log, trail),
    advance(ms: number) {
      time += ms;
    },
    put: (version: number, value: unknown) =>
      service.put('api_key', { version, value }, admin, log, trail),
  };
}

describe('runtime settings', () => {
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
    expect(f.deleteExpiredForPolicy.mock.calls).toEqual([
      [1_800, 3_600],
      [1_800, 3_600],
      [300, 43_200],
      [300, 43_200],
    ]);
    expect(f.deleteExpiredForPolicy.mock.invocationCallOrder).toHaveLength(4);
    for (const [index, order] of f.deleteExpiredForPolicy.mock.invocationCallOrder.entries()) {
      expect(order).toBeGreaterThan(f.append.mock.invocationCallOrder[index] ?? Infinity);
    }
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
      source: 'database',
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
    const current = { key: 'api_key', value: 50, source: 'database', version: 2 };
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
});
