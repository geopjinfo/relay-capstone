import * as z from 'zod/mini';
import {
  resolveSetting,
  RUNTIME_SETTINGS,
  RuntimeSettingKey,
  SettingRollback,
  SettingsRollback,
  SettingWrite,
  type SettingHistory,
  type SettingHistoryEntry,
  type BootSetting,
  type RelayProfile,
  type SettingKey,
  type SettingLevel,
  type WorkspaceSetting,
} from '@relay/contract';
import type {
  AuditEventRecord,
  AuditReadRepository,
  AuditRepository,
  SettingsRepository,
  StoredSetting,
  UnitOfWork,
} from '@relay/db';
import type { Cache } from '@relay/platform';
import { auditSourceOf, type AuditSource, type AuthTrail } from '../lib/audit-source.js';
import { can, type Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** The most versions one history read returns, and the most a rollback looks back through. */
export const SETTING_HISTORY_MAX = 100;

// The summary every workspace setting write records (REQ-430, REQ-444).
const ChangeSummary = z.object({
  value: z.object({ before: z.nullable(z.int()), after: z.nullable(z.int()) }),
  version: z.int(),
  rollback_to: z.optional(z.int()),
  rollback_before: z.optional(z.string()),
});

function toEntry(event: AuditEventRecord): SettingHistoryEntry {
  const parsed = ChangeSummary.safeParse(event.summary);
  // Runtime keys' setting_changed rows are written only here, so another shape is a bug to surface.
  if (!parsed.success) throw new Error(`audit event ${event.id} has an unexpected setting summary`);
  const { value, version, rollback_to, rollback_before } = parsed.data;
  return {
    version,
    before: value.before,
    after: value.after,
    actor_type: event.actorType,
    actor_id: event.actorId,
    at: event.occurredAt,
    rollback_to: rollback_to ?? null,
    rollback_before: rollback_before ?? null,
  };
}

const historyOf = (key: RuntimeSettingKey) =>
  ({ targetType: 'setting', targetId: key, action: 'setting_changed' }) as const;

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
    auditRead: Pick<AuditReadRepository, 'page'>;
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
  const writerId = (actor: Writer) => (actor.kind === 'session' ? actor.userId : actor.keyId);

  type Repos = Parameters<Parameters<typeof uow.transaction>[0]>[0];
  const conflict = () =>
    fail('revision_conflict', 'Setting changed. Read its latest version and retry.');

  /** One workspace write inside the caller's transaction, audited with any rollback note. */
  async function putWorkspace(
    { settings, audit }: Repos,
    key: RuntimeSettingKey,
    version: number,
    after: number | null,
    changedBy: string,
    source: AuditSource,
    note: { readonly rollback_to?: number; readonly rollback_before?: string } = {},
  ): Promise<Result<void>> {
    const def = RUNTIME_SETTINGS[key];
    // A rolled-back value was valid when written; check it against today's bounds anyway.
    if (after !== null && !def.schema.safeParse(after).success) {
      return fail('invalid_request', 'Value is outside the allowed range');
    }
    // Resolution prefers a binding org value anyway, so an org write racing this check
    // can't change what applies; the check only tells the caller why.
    const org = (await settings.listOrg()).find((row) => row.key === key);
    if (workspaceLocked(key, def.schema.safeParse(org?.value).data)) {
      return fail(
        'forbidden',
        'The organization sets this value and workspaces cannot override it',
      );
    }
    const changed = await settings.put(key, version, after, changedBy);
    if (changed === undefined) return conflict();
    const before = def.schema.safeParse(changed.before?.value);
    await recordAudit(audit, source, {
      area: 'data',
      action: 'setting_changed',
      targetType: 'setting',
      targetId: key,
      summary: {
        value: { before: before.success ? before.data : null, after },
        version: changed.after.version,
        ...note,
      },
    });
    return ok(undefined);
  }

  const rowsIn = async ({ settings }: Repos): Promise<SettingRows> => ({
    workspace: await settings.list(),
    org: await settings.listOrg(),
  });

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
    const changedBy = writerId(actor);
    const result = await uow.transaction(async (repos): Promise<Result<SettingRows>> => {
      if (level === 'workspace') {
        const put = await putWorkspace(repos, key, version, after, changedBy, source);
        return put.ok ? ok(await rowsIn(repos)) : put;
      }
      const { settings, audit } = repos;
      const orgId = actor.kind === 'session' ? await settings.orgAdminOf(actor.userId) : undefined;
      if (orgId === undefined)
        return fail('forbidden', 'An organization owner or admin is required');
      const changed = await settings.putOrg(orgId, key, version, after, changedBy);
      if (changed === undefined) return conflict();
      const before = def.schema.safeParse(changed.before?.value);
      await recordAudit(audit, source, {
        area: 'data',
        action: 'org_setting_changed',
        targetType: 'setting',
        targetId: key,
        summary: {
          value: { before: before.success ? before.data : null, after },
          version: changed.after.version,
        },
      });
      return ok(await rowsIn(repos));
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

  /**
   * The workspace value just before `before`, or 'unchanged' when nothing changed since. It must be
   * known from kept history: retention drops the oldest audit rows first, so with no row before the
   * cut, the oldest row since must be version 1 for its `before` to be the value then.
   */
  async function valueBefore(
    { auditRead }: Repos,
    key: RuntimeSettingKey,
    before: string,
    currentVersion: number,
  ): Promise<Result<number | null | 'unchanged'>> {
    const earlier = await auditRead.page({ ...historyOf(key), to: before }, 1);
    const last = earlier.events[0];
    if (last !== undefined) return ok(toEntry(last).after);
    if (currentVersion === 0) return ok('unchanged');
    const since = await auditRead.page({ ...historyOf(key), from: before }, SETTING_HISTORY_MAX);
    const first = since.events.at(-1);
    if (since.next !== null || first === undefined || toEntry(first).version !== 1) {
      return fail(
        'range_too_large',
        `${key}'s value at that time is not in the kept history; pick a later time`,
      );
    }
    return ok(toEntry(first).before);
  }

  /** Rollbacks need what a write needs, and the graded profile never changes settings. */
  function canRollback(actor: Actor | undefined): actor is Writer {
    return profile !== 'graded' && allows(actor);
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
    async history(key: RuntimeSettingKey): Promise<SettingHistory> {
      const { value } = await uow.transaction(async ({ auditRead }) => ({
        ok: true,
        value: await auditRead.page(historyOf(key), SETTING_HISTORY_MAX),
      }));
      return { key, entries: value.events.map(toEntry), truncated: value.next !== null };
    },
    async rollback(
      key: RuntimeSettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ): Promise<Result<WorkspaceSetting>> {
      if (!canRollback(actor)) return denied();
      const parsed = SettingRollback.safeParse(body);
      if (!parsed.success) return fail('invalid_request', 'to_version and version are required');
      const { to_version: toVersion, version } = parsed.data;
      const source = auditSourceOf(actor, trail.requestId, trail.traceId);
      const result = await uow.transaction(async (repos): Promise<Result<SettingRows>> => {
        const page = await repos.auditRead.page(historyOf(key), SETTING_HISTORY_MAX);
        const target = page.events.map(toEntry).find((entry) => entry.version === toVersion);
        if (target === undefined) {
          return fail('not_found', `Version ${String(toVersion)} is not in this setting's history`);
        }
        const current = (await repos.settings.list()).find((row) => row.key === key);
        if ((current?.version ?? 0) !== version) return conflict();
        const now = RUNTIME_SETTINGS[key].schema.safeParse(current?.value).data ?? null;
        if (now === target.after) return ok(await rowsIn(repos));
        const put = await putWorkspace(repos, key, version, target.after, writerId(actor), source, {
          rollback_to: toVersion,
        });
        return put.ok ? ok(await rowsIn(repos)) : put;
      });
      if (!result.ok) return result;
      cache.invalidate(workspaceId);
      const setting = effective(key, result.value);
      log.info(
        { key, rollbackTo: toVersion, version: setting.version, workspaceId },
        'runtime setting rolled back',
      );
      return ok(setting);
    },
    async rollbackAll(
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ): Promise<Result<WorkspaceSetting[]>> {
      if (!canRollback(actor)) return denied();
      const parsed = SettingsRollback.safeParse(body);
      if (!parsed.success) {
        return fail(
          'invalid_request',
          'before and the version of every runtime setting are required',
        );
      }
      const { before, versions } = parsed.data;
      const source = auditSourceOf(actor, trail.requestId, trail.traceId);
      const changed: RuntimeSettingKey[] = [];
      const result = await uow.transaction(async (repos): Promise<Result<SettingRows>> => {
        changed.length = 0;
        const rows = await repos.settings.list();
        for (const key of RuntimeSettingKey.options) {
          const current = rows.find((row) => row.key === key);
          if ((current?.version ?? 0) !== versions[key]) return conflict();
          const then = await valueBefore(repos, key, before, current?.version ?? 0);
          if (!then.ok) return then;
          const now = RUNTIME_SETTINGS[key].schema.safeParse(current?.value).data ?? null;
          if (then.value === 'unchanged' || then.value === now) continue;
          const put = await putWorkspace(
            repos,
            key,
            versions[key],
            then.value,
            writerId(actor),
            source,
            {
              rollback_before: before,
            },
          );
          if (!put.ok) return put;
          changed.push(key);
        }
        return ok(await rowsIn(repos));
      });
      if (!result.ok) return result;
      cache.invalidate(workspaceId);
      log.info({ before, keys: changed, workspaceId }, 'runtime settings rolled back');
      return ok(RuntimeSettingKey.options.map((key) => effective(key, result.value)));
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
