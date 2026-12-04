import {
  RUNTIME_SETTINGS,
  RuntimeSettingKey,
  SettingWrite,
  type BootSetting,
  type RelayProfile,
  type SettingKey,
  type WorkspaceSetting,
} from '@relay/contract';
import type { AuditRepository, SettingsRepository, StoredSetting, UnitOfWork } from '@relay/db';
import type { Cache } from '@relay/platform';
import { auditSourceOf, type AuthTrail } from '../lib/audit-source.js';
import { can, type Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok } from './result.js';

export interface SettingsEnv {
  readonly overrides: Readonly<Partial<Record<RuntimeSettingKey, number>>>;
  readonly profileFromEnv: boolean;
  readonly windowOverride?: number;
}

export function createSettingsService(deps: {
  readonly profile: RelayProfile;
  readonly workspaceId: string;
  readonly env: SettingsEnv;
  readonly windowSeconds: number;
  readonly cache: Cache<Promise<StoredSetting[]>>;
  readonly uow: UnitOfWork<{
    settings: SettingsRepository;
    audit: Pick<AuditRepository, 'append'>;
  }>;
}) {
  const { profile, workspaceId, cache, env, uow } = deps;
  const boot: Record<BootSetting['key'], BootSetting> = {
    profile: {
      key: 'profile',
      scope: 'boot',
      value: profile,
      source: env.profileFromEnv ? 'env' : 'default',
      readonly: true,
    },
    rate_window_seconds: {
      key: 'rate_window_seconds',
      scope: 'boot',
      value: env.windowOverride ?? deps.windowSeconds,
      source: env.windowOverride === undefined ? 'default' : 'env',
      readonly: true,
    },
  };

  async function readRows(): Promise<StoredSetting[]> {
    const { value } = await uow.transaction(async ({ settings }) => ({
      ok: true,
      value: await settings.list(),
    }));
    return value;
  }

  function cachedRows(): Promise<StoredSetting[]> {
    const cached = cache.get(workspaceId);
    if (cached !== undefined) return cached;
    // Cache the in-flight read. A write may invalidate it before it settles.
    const read = readRows().catch((err: unknown) => {
      if (cache.get(workspaceId) === read) cache.invalidate(workspaceId);
      throw err;
    });
    cache.put(workspaceId, read, 5_000);
    return read;
  }

  function effective(key: RuntimeSettingKey, row: StoredSetting | undefined): WorkspaceSetting {
    const def = RUNTIME_SETTINGS[key];
    const override = env.overrides[key];
    const stored = row === undefined ? undefined : def.schema.safeParse(row.value).data;
    return {
      key,
      scope: def.scope,
      value: override ?? stored ?? def.default,
      source: override !== undefined ? 'env' : stored !== undefined ? 'database' : 'default',
      readonly: profile === 'graded',
      version: row?.version ?? 0,
      changed_by: row?.changed_by ?? null,
      changed_at: row?.changed_at.toISOString() ?? null,
    };
  }

  function allows(actor: Actor | undefined): actor is Exclude<Actor, { kind: 'demo_token' }> {
    return (
      actor !== undefined &&
      actor.kind !== 'demo_token' &&
      can(actor, 'settings:manage', { workspaceId })
    );
  }

  return {
    allows,
    async runtime(key: RuntimeSettingKey) {
      return effective(
        key,
        (await cachedRows()).find((row) => row.key === key),
      );
    },
    async get(key: SettingKey) {
      if (key === 'profile' || key === 'rate_window_seconds') return boot[key];
      return effective(
        key,
        (await readRows()).find((row) => row.key === key),
      );
    },
    async list() {
      const stored = await readRows();
      return [
        ...Object.values(boot),
        ...RuntimeSettingKey.options.map((key) =>
          effective(
            key,
            stored.find((row) => row.key === key),
          ),
        ),
      ];
    },
    async put(
      key: SettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ) {
      if (
        !allows(actor) ||
        profile === 'graded' ||
        key === 'profile' ||
        key === 'rate_window_seconds'
      ) {
        return fail('forbidden', 'This setting cannot be changed by this request');
      }
      const parsed = SettingWrite.safeParse(body);
      if (!parsed.success)
        return fail('invalid_request', 'A numeric value and version are required');
      const { version } = parsed.data;
      const def = RUNTIME_SETTINGS[key];
      const value = def.schema.safeParse(parsed.data.value);
      if (!value.success) return fail('invalid_request', 'Value is outside the allowed range');
      const source = auditSourceOf(actor, trail.requestId, trail.traceId);
      const changedBy = actor.kind === 'session' ? actor.userId : actor.keyId;
      const result = await uow.transaction(async ({ settings, audit }) => {
        const changed = await settings.put(key, version, value.data, changedBy);
        if (changed === undefined)
          return fail('revision_conflict', 'Setting changed. Read its latest version and retry.');
        const before = def.schema.safeParse(changed.before?.value);
        await recordAudit(audit, source, {
          area: 'data',
          action: 'setting_changed',
          targetType: 'setting',
          targetId: key,
          summary: {
            value: { before: before.success ? before.data : null, after: value.data },
            version: changed.after.version,
          },
        });
        return ok(effective(key, changed.after));
      });
      if (result.ok) {
        cache.invalidate(workspaceId);
        log.info({ key, version: result.value.version, workspaceId }, 'runtime setting changed');
      }
      return result;
    },
  };
}
