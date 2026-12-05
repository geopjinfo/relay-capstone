import {
  resolveSetting,
  RUNTIME_SETTINGS,
  RuntimeSettingKey,
  SettingWrite,
  type BootSetting,
  type RelayProfile,
  type SettingKey,
  type SettingLevel,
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

/** Stored rows at each level; the workspace's own and its org's (REQ-450). */
export interface SettingRows {
  readonly workspace: readonly StoredSetting[];
  readonly org: readonly StoredSetting[];
}

type Writer = Exclude<Actor, { kind: 'demo_token' }>;

export function createSettingsService(deps: {
  readonly profile: RelayProfile;
  readonly workspaceId: string;
  readonly env: SettingsEnv;
  readonly windowSeconds: number;
  readonly cache: Cache<Promise<SettingRows>>;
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

  async function readRows(): Promise<SettingRows> {
    const { value } = await uow.transaction(async ({ settings }) => ({
      ok: true,
      value: { workspace: await settings.list(), org: await settings.listOrg() },
    }));
    return value;
  }

  function cachedRows(): Promise<SettingRows> {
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

  function effective(key: RuntimeSettingKey, rows: SettingRows): WorkspaceSetting {
    const def = RUNTIME_SETTINGS[key];
    const own = rows.workspace.find((row) => row.key === key);
    const org = rows.org.find((row) => row.key === key);
    // An invalid or cleared value reads as unset, so the next level applies.
    const valid = (row: StoredSetting | undefined) =>
      row === undefined ? undefined : def.schema.safeParse(row.value).data;
    const orgValue = valid(org);
    const workspaceValue = valid(own);
    const { value, source } = resolveSetting(def, {
      ...(env.overrides[key] === undefined ? {} : { env: env.overrides[key] }),
      ...(orgValue === undefined ? {} : { org: orgValue }),
      ...(workspaceValue === undefined ? {} : { workspace: workspaceValue }),
    });
    return {
      key,
      scope: def.scope,
      value,
      source,
      levels: [...def.levels],
      workspace_override: def.workspace_override,
      readonly: profile === 'graded' || workspaceLocked(key, orgValue),
      version: own?.version ?? 0,
      workspace_value: workspaceValue ?? null,
      changed_by: own?.changed_by ?? null,
      changed_at: own?.changed_at.toISOString() ?? null,
      org_value: orgValue ?? null,
      org_version: org?.version ?? 0,
      org_changed_by: org?.changed_by ?? null,
      org_changed_at: org?.changed_at.toISOString() ?? null,
    };
  }

  // A workspace may not set a value its org has bound (REQ-450).
  function workspaceLocked(key: RuntimeSettingKey, orgValue: number | undefined): boolean {
    const def = RUNTIME_SETTINGS[key];
    return !def.levels.includes('workspace') || (!def.workspace_override && orgValue !== undefined);
  }

  function allows(actor: Actor | undefined): actor is Exclude<Actor, { kind: 'demo_token' }> {
    return (
      actor !== undefined &&
      actor.kind !== 'demo_token' &&
      can(actor, 'settings:manage', { workspaceId })
    );
  }

  const denied = () => fail('forbidden', 'This setting cannot be changed by this request');

  async function write(
    level: SettingLevel,
    key: RuntimeSettingKey,
    body: unknown,
    actor: Writer,
    log: Logger,
    trail: AuthTrail,
  ) {
    const def = RUNTIME_SETTINGS[key];
    if (profile === 'graded' || !def.levels.includes(level)) return denied();
    const parsed = SettingWrite.safeParse(body);
    if (!parsed.success) {
      return fail('invalid_request', 'A numeric or null value and a version are required');
    }
    const { version } = parsed.data;
    const value = parsed.data.value === null ? undefined : def.schema.safeParse(parsed.data.value);
    if (value !== undefined && !value.success) {
      return fail('invalid_request', 'Value is outside the allowed range');
    }
    const after = value?.data ?? null;
    const source = auditSourceOf(actor, trail.requestId, trail.traceId);
    const changedBy = actor.kind === 'session' ? actor.userId : actor.keyId;
    const result = await uow.transaction(async ({ settings, audit }) => {
      let orgId: string | undefined;
      if (level === 'org') {
        orgId = actor.kind === 'session' ? await settings.orgAdminOf(actor.userId) : undefined;
        if (orgId === undefined)
          return fail('forbidden', 'An organization owner or admin is required');
      } else {
        // Resolution prefers a binding org value anyway, so an org write racing this check
        // can't change what applies; the check only tells the caller why.
        const org = (await settings.listOrg()).find((row) => row.key === key);
        if (workspaceLocked(key, def.schema.safeParse(org?.value).data)) {
          return fail(
            'forbidden',
            'The organization sets this value and workspaces cannot override it',
          );
        }
      }
      const changed =
        orgId === undefined
          ? await settings.put(key, version, after, changedBy)
          : await settings.putOrg(orgId, key, version, after, changedBy);
      if (changed === undefined)
        return fail('revision_conflict', 'Setting changed. Read its latest version and retry.');
      const before = def.schema.safeParse(changed.before?.value);
      await recordAudit(audit, source, {
        area: 'data',
        action: level === 'org' ? 'org_setting_changed' : 'setting_changed',
        targetType: 'setting',
        targetId: key,
        summary: {
          value: { before: before.success ? before.data : null, after },
          version: changed.after.version,
        },
      });
      return ok({ workspace: await settings.list(), org: await settings.listOrg() });
    });
    if (!result.ok) return result;
    cache.invalidate(workspaceId);
    const setting = effective(key, result.value);
    log.info(
      { key, level, version: level === 'org' ? setting.org_version : setting.version, workspaceId },
      'runtime setting changed',
    );
    return ok(setting);
  }

  return {
    allows,
    async runtime(key: RuntimeSettingKey) {
      return effective(key, await cachedRows());
    },
    async get(key: SettingKey) {
      if (key === 'profile' || key === 'rate_window_seconds') return boot[key];
      return effective(key, await readRows());
    },
    async list() {
      const rows = await readRows();
      return [...Object.values(boot), ...RuntimeSettingKey.options.map((k) => effective(k, rows))];
    },
    put(key: SettingKey, body: unknown, actor: Actor | undefined, log: Logger, trail: AuthTrail) {
      if (!allows(actor) || key === 'profile' || key === 'rate_window_seconds') {
        return Promise.resolve(denied());
      }
      return write('workspace', key, body, actor, log, trail);
    },
    putOrg(
      key: RuntimeSettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ) {
      // Keys belong to one workspace, so only a person can set what the whole org inherits.
      if (actor?.kind !== 'session') return Promise.resolve(denied());
      return write('org', key, body, actor, log, trail);
    },
  };
}
