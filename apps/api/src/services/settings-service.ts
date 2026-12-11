import * as z from 'zod/mini';
import {
  resolveSetting,
  RUNTIME_SETTINGS,
  RuntimeSettingKey,
  SettingRollback,
  SettingsImport,
  SettingsRollback,
  SettingWrite,
  type SettingHistory,
  type SettingHistoryEntry,
  type SettingsDocument,
  type SettingsImportResult,
  type BootSetting,
  type Limit,
  type LimitsList,
  type RelayProfile,
  type SettingKey,
  type SettingLevel,
  type WorkspaceSetting,
} from '@relay/contract';
import type {
  AuditEventRecord,
  AuditReadRepository,
  AuditRepository,
  SessionPolicyScope,
  SettingsRepository,
  StoredSetting,
  UnitOfWork,
} from '@relay/db';
import type { Cache } from '@relay/platform';
import { sessionLimitIssue } from '../config.js';
import { auditSourceOf, type AuditSource, type AuthTrail } from '../lib/audit-source.js';
import { apiKeyLimit, type OrgRateLimits } from '../lib/org-rate-plans.js';
import { can, type Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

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
  readonly maxReadyJobsOverride?: number;
}

/**
 * The limits a startup sweep ends sessions past (REQ-436, D-2666), or null when the environment
 * sets neither. An environment limit binds every workspace; an unset one is taken at its
 * maximum, which no workspace can exceed, so the sweep never ends a session some policy allows.
 */
export function startupSweepLimits(
  env: SettingsEnv,
): { readonly idleSeconds: number; readonly absoluteSeconds: number } | null {
  const idle = env.overrides.session_idle_minutes;
  const absolute = env.overrides.session_absolute_hours;
  if (idle === undefined && absolute === undefined) return null;
  return {
    idleSeconds: (idle ?? RUNTIME_SETTINGS.session_idle_minutes.bounds.max) * 60,
    absoluteSeconds: (absolute ?? RUNTIME_SETTINGS.session_absolute_hours.bounds.max) * 3_600,
  };
}

/** What the api enforces outside the settings store, for the limits list (REQ-442). */
export interface LimitsFacts {
  readonly rateLimitsOn: boolean;
  readonly admissionOn: boolean;
  // The cap admission enforces, or would enforce with its flag on.
  readonly maxReadyJobs: number;
  readonly maxBodyBytes: number;
  /** Multi mode with rate limits on: `RELAY_RATE_SESSION` and the request workspace's org limits (REQ-787). */
  readonly requests?: {
    readonly session: number;
    readonly org: () => Promise<OrgRateLimits | null>;
  };
}

const RATE_LIMIT_KEYS = ['hook_ip', 'hook_workflow', 'api_key'] as const;

/** Stored rows at each level; the workspace's own and its org's (REQ-450). */
export interface SettingRows {
  readonly workspace: readonly StoredSetting[];
  readonly org: readonly StoredSetting[];
}

type ProposedSetting = { level: SettingLevel; key: RuntimeSettingKey; value: number | null };

type Writer = Exclude<Actor, { kind: 'demo_token' }>;

export function createSettingsService(deps: {
  readonly profile: RelayProfile;
  readonly workspaceId: WorkspaceRef;
  readonly env: SettingsEnv;
  readonly windowSeconds: number;
  readonly limits: LimitsFacts;
  readonly cache: Cache<Promise<SettingRows>>;
  /**
   * Settings whose feature is off in this process, with why: turning one on would look like a
   * control while doing nothing, so only clearing it or 0 is accepted (REQ-591).
   */
  readonly inactive?: Readonly<Partial<Record<RuntimeSettingKey, string>>>;
  readonly uow: UnitOfWork<{
    settings: SettingsRepository;
    audit: Pick<AuditRepository, 'append'>;
    auditRead: Pick<AuditReadRepository, 'page'>;
    sessions: {
      deleteExpiredForPolicy(
        scope: SessionPolicyScope,
        idleSeconds: number,
        absoluteSeconds: number,
      ): Promise<void>;
    };
  }>;
}) {
  const { profile, cache, env, uow } = deps;
  // Read when used, so each request reads and clears its own workspace's settings (REQ-711).
  const workspaceId = (): string => workspaceOf(deps.workspaceId);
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
      value: await settings.listLevels(),
    }));
    return value;
  }

  function cachedRows(): Promise<SettingRows> {
    const cached = cache.get(workspaceId());
    if (cached !== undefined) return cached;
    // Cache the in-flight read. A write may invalidate it before it settles.
    const read = readRows().catch((err: unknown) => {
      if (cache.get(workspaceId()) === read) cache.invalidate(workspaceId());
      throw err;
    });
    cache.put(workspaceId(), read, 5_000);
    return read;
  }

  function effective(
    key: RuntimeSettingKey,
    rows: SettingRows,
    proposed?: ProposedSetting,
  ): WorkspaceSetting {
    const def = RUNTIME_SETTINGS[key];
    const own = rows.workspace.find((row) => row.key === key);
    const org = rows.org.find((row) => row.key === key);
    // An invalid or cleared value reads as unset, so the next level applies.
    const valid = (level: SettingLevel, row: StoredSetting | undefined) =>
      def.schema.safeParse(
        proposed?.key === key && proposed.level === level ? proposed.value : row?.value,
      ).data;
    const orgValue = valid('org', org);
    const workspaceValue = valid('workspace', own);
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

  function sessionLimits(rows: SettingRows, proposed?: ProposedSetting) {
    return {
      idleSeconds: effective('session_idle_minutes', rows, proposed).value * 60,
      absoluteSeconds: effective('session_absolute_hours', rows, proposed).value * 3_600,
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
      can(actor, 'settings:manage', { workspaceId: workspaceId() })
    );
  }

  const denied = () => fail('forbidden', 'This setting cannot be changed by this request');

  const writerId = (actor: Writer) => (actor.kind === 'session' ? actor.userId : actor.keyId);
  const conflict = () =>
    fail('revision_conflict', 'Setting changed. Read its latest version and retry.');
  // Session policy is a person's call, so keys and the graded profile never change it.
  const writable = (level: SettingLevel, key: RuntimeSettingKey, actor: Writer) => {
    const def = RUNTIME_SETTINGS[key];
    return (
      profile !== 'graded' &&
      def.levels.includes(level) &&
      (def.section !== 'security' || actor.kind === 'session')
    );
  };

  type Repos = Parameters<Parameters<typeof uow.transaction>[0]>[0];

  interface Change {
    readonly level: SettingLevel;
    readonly key: RuntimeSettingKey;
    readonly version: number;
    readonly after: number | null;
    readonly actor: Writer;
    readonly source: AuditSource;
    readonly note?: {
      readonly rollback_to?: number;
      readonly rollback_before?: string;
      readonly imported?: true;
    };
    /**
     * A section rollback checks the session pair and cleans up once, against the final values,
     * so a valid restore isn't refused for a halfway state (REQ-444).
     */
    readonly policyChecked?: boolean;
  }

  /**
   * After a multi-key write: checks the session pair once against the final values and cleans up
   * expired sessions once, at the tighter of the old and new policy, as a single PUT would do.
   */
  async function settlePolicy(
    repos: Repos,
    policyOrgId: string | undefined,
    rows: SettingRows,
    changed: readonly RuntimeSettingKey[],
  ): Promise<Result<SettingRows>> {
    const updated = await repos.settings.listLevels();
    const isLimit = (k: RuntimeSettingKey) =>
      k === 'session_idle_minutes' || k === 'session_absolute_hours';
    if (policyOrgId !== undefined && changed.some(isLimit)) {
      const previous = sessionLimits(rows);
      const next = sessionLimits(updated);
      const issue = sessionLimitIssue(next.idleSeconds, next.absoluteSeconds);
      if (issue !== undefined) return fail('invalid_request', issue.message);
      // Rollbacks and imports write workspace values only.
      await repos.sessions.deleteExpiredForPolicy(
        { level: 'workspace', workspaceId: workspaceId() },
        Math.min(previous.idleSeconds, next.idleSeconds),
        Math.min(previous.absoluteSeconds, next.absoluteSeconds),
      );
    }
    return ok(updated);
  }

  /**
   * The workspace's own value of each key, null where it inherits. A stored value outside today's
   * bounds already reads as unset everywhere else, so it exports as null too.
   */
  function ownValues(rows: SettingRows, keys: readonly RuntimeSettingKey[]) {
    return keys.map((key) => {
      const row = rows.workspace.find((r) => r.key === key);
      return {
        key,
        value: RUNTIME_SETTINGS[key].schema.safeParse(row?.value).data ?? null,
        version: row?.version ?? 0,
      };
    });
  }

  function importPlan(rows: SettingRows, document: SettingsDocument) {
    const keys = RuntimeSettingKey.options.filter((k) => document.runtime[k] !== undefined);
    const own = ownValues(rows, keys);
    const versions: Partial<Record<RuntimeSettingKey, number>> = {};
    for (const { key, version } of own) versions[key] = version;
    const changes = own.flatMap(({ key, value, version }) => {
      const after = document.runtime[key] ?? null;
      return after === value ? [] : [{ key, before: value, after, version }];
    });
    return { keys, versions, changes };
  }

  /**
   * One setting write inside the caller's transaction: the session-policy lock and expiry cleanup
   * (REQ-436), the org binding (REQ-450), the versioned put and its audit row. A PUT and every
   * rollback (REQ-444) come through here, so none can skip a check.
   */
  async function applyIn({ settings, audit, sessions }: Repos, c: Change): Promise<Result<void>> {
    const { level, key, version, after } = c;
    const def = RUNTIME_SETTINGS[key];
    // A rolled-back value was valid when written; check it against today's bounds anyway.
    if (after !== null && !def.schema.safeParse(after).success) {
      return fail('invalid_request', 'Value is outside the allowed range');
    }
    const offBecause = deps.inactive?.[key];
    if (offBecause !== undefined && after !== null && after !== 0)
      return fail('invalid_request', offBecause);
    let orgId: string | undefined;
    if (level === 'org') {
      orgId = c.actor.kind === 'session' ? await settings.orgAdminOf(c.actor.userId) : undefined;
      if (orgId === undefined)
        return fail('forbidden', 'An organization owner or admin is required');
    }
    const changesLimits = key === 'session_idle_minutes' || key === 'session_absolute_hours';
    const policyOrgId = def.section === 'security' ? await settings.lockSessionPolicy() : undefined;
    const rows = await settings.listLevels();
    if (level === 'workspace') {
      const org = rows.org.find((row) => row.key === key);
      if (workspaceLocked(key, def.schema.safeParse(org?.value).data)) {
        return fail(
          'forbidden',
          'The organization sets this value and workspaces cannot override it',
        );
      }
    }
    let expiryPolicy: ReturnType<typeof sessionLimits> | undefined;
    if (changesLimits && c.policyChecked !== true) {
      if ((rows[level].find((row) => row.key === key)?.version ?? 0) !== version) return conflict();
      const next = sessionLimits(rows, { level, key, value: after });
      const issue = sessionLimitIssue(next.idleSeconds, next.absoluteSeconds);
      if (issue !== undefined) return fail('invalid_request', issue.message);
      const previous = sessionLimits(rows);
      if (
        previous.idleSeconds !== next.idleSeconds ||
        previous.absoluteSeconds !== next.absoluteSeconds
      ) {
        expiryPolicy = {
          idleSeconds: Math.min(previous.idleSeconds, next.idleSeconds),
          absoluteSeconds: Math.min(previous.absoluteSeconds, next.absoluteSeconds),
        };
      }
    }
    const changedBy = writerId(c.actor);
    const changed =
      orgId === undefined
        ? await settings.put(key, version, after, changedBy)
        : await settings.putOrg(orgId, key, version, after, changedBy);
    if (changed === undefined) return conflict();
    const before = def.schema.safeParse(changed.before?.value);
    await recordAudit(audit, c.source, {
      area: 'data',
      action: level === 'org' ? 'org_setting_changed' : 'setting_changed',
      targetType: 'setting',
      targetId: key,
      summary: {
        value: { before: before.success ? before.data : null, after },
        version: changed.after.version,
        ...c.note,
      },
    });
    if (expiryPolicy !== undefined && policyOrgId !== undefined) {
      // Use the database clock late in the transaction so a looser policy cannot revive sessions.
      // An org value reaches every workspace in the org; a workspace value only its own members.
      await sessions.deleteExpiredForPolicy(
        level === 'org'
          ? { level: 'org', orgId: policyOrgId }
          : { level: 'workspace', workspaceId: workspaceId() },
        expiryPolicy.idleSeconds,
        expiryPolicy.absoluteSeconds,
      );
    }
    return ok(undefined);
  }

  async function write(
    level: SettingLevel,
    key: RuntimeSettingKey,
    body: unknown,
    actor: Writer,
    log: Logger,
    trail: AuthTrail,
  ) {
    const def = RUNTIME_SETTINGS[key];
    if (!writable(level, key, actor)) return denied();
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
    const result = await uow.transaction(async (repos): Promise<Result<SettingRows>> => {
      const applied = await applyIn(repos, { level, key, version, after, actor, source });
      return applied.ok ? ok(await repos.settings.listLevels()) : applied;
    });
    if (!result.ok) return result;
    cache.invalidate(workspaceId());
    const setting = effective(key, result.value);
    log.info(
      {
        key,
        level,
        version: level === 'org' ? setting.org_version : setting.version,
        workspaceId: workspaceId(),
      },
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

  return {
    allows,
    sessionLimits: async () => sessionLimits(await cachedRows()),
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
    async limits(): Promise<LimitsList> {
      const facts = deps.limits;
      const rows = await readRows();
      // Rate limits resolve through effective(), so this list never disagrees with GET /settings/runtime.
      const rate = RATE_LIMIT_KEYS.map((key): Limit => {
        const setting = effective(key, rows);
        return {
          key,
          value: setting.value,
          unit: 'requests',
          source: setting.source,
          env: RUNTIME_SETTINGS[key].env,
          flag: 'RELAY_RATE_LIMITS',
          enforced: facts.rateLimitsOn,
          // A write under an env override is stored but changes nothing until the env is unset.
          editable: !setting.readonly && setting.source !== 'env',
        };
      });
      const window = boot.rate_window_seconds;
      const requests = facts.requests;
      const org = requests === undefined ? null : await requests.org();
      return {
        limits: [
          ...rate,
          {
            key: 'rate_window_seconds',
            value: env.windowOverride ?? deps.windowSeconds,
            unit: 'seconds',
            source: window.source,
            env: 'RELAY_RATE_WINDOW_SECONDS',
            flag: 'RELAY_RATE_LIMITS',
            enforced: facts.rateLimitsOn,
            editable: false,
          },
          {
            key: 'max_ready_jobs',
            value: facts.maxReadyJobs,
            unit: 'jobs',
            source: env.maxReadyJobsOverride === undefined ? 'default' : 'env',
            env: 'RELAY_MAX_READY_JOBS',
            flag: 'RELAY_QUEUE_ADMISSION',
            enforced: facts.admissionOn,
            editable: false,
          },
          {
            key: 'max_body_bytes',
            value: facts.maxBodyBytes,
            unit: 'bytes',
            source: 'default',
            env: null,
            flag: null,
            enforced: true,
            editable: false,
          },
        ],
        ...(requests === undefined
          ? {}
          : { session: { value: requests.session, unit: 'requests', env: 'RELAY_RATE_SESSION' } }),
        ...(org === null
          ? {}
          : {
              org: {
                requests_per_window: org.requests,
                // The same pick the limiter makes for a key of this workspace.
                api_key_requests_per_window: apiKeyLimit(effective('api_key', rows), org),
              },
            }),
      };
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
      if (!allows(actor) || !writable('workspace', key, actor)) return denied();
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
        const rows = await repos.settings.listLevels();
        const current = rows.workspace.find((row) => row.key === key);
        if ((current?.version ?? 0) !== version) return conflict();
        const now = RUNTIME_SETTINGS[key].schema.safeParse(current?.value).data ?? null;
        if (now === target.after) return ok(rows);
        const applied = await applyIn(repos, {
          level: 'workspace',
          key,
          version,
          after: target.after,
          actor,
          source,
          note: { rollback_to: toVersion },
        });
        return applied.ok ? ok(await repos.settings.listLevels()) : applied;
      });
      if (!result.ok) return result;
      cache.invalidate(workspaceId());
      const setting = effective(key, result.value);
      log.info(
        { key, rollbackTo: toVersion, version: setting.version, workspaceId: workspaceId() },
        'runtime setting rolled back',
      );
      return ok(setting);
    },
    async rollbackSection(
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ): Promise<Result<WorkspaceSetting[]>> {
      if (!allows(actor)) return denied();
      const parsed = SettingsRollback.safeParse(body);
      if (!parsed.success) {
        return fail('invalid_request', 'section, before and versions are required');
      }
      const { section, before, versions } = parsed.data;
      const keys = RuntimeSettingKey.options.filter((k) => RUNTIME_SETTINGS[k].section === section);
      const sent = Object.keys(versions);
      if (sent.length !== keys.length || keys.some((k) => versions[k] === undefined)) {
        return fail(
          'invalid_request',
          `versions must name every ${section} setting: ${keys.join(', ')}`,
        );
      }
      if (keys.some((k) => !writable('workspace', k, actor))) return denied();
      const source = auditSourceOf(actor, trail.requestId, trail.traceId);
      const changed: RuntimeSettingKey[] = [];
      const result = await uow.transaction(async (repos): Promise<Result<SettingRows>> => {
        changed.length = 0;
        // First the audit reads, before any lock, so a long scan holds up no other writer.
        const plan: { key: RuntimeSettingKey; after: number | null }[] = [];
        for (const key of keys) {
          const then = await valueBefore(repos, key, before, versions[key] ?? 0);
          if (!then.ok) return then;
          if (then.value !== 'unchanged') plan.push({ key, after: then.value });
        }
        const policyOrgId =
          section === 'security' ? await repos.settings.lockSessionPolicy() : undefined;
        // Under the lock: every key must still be at the version the caller saw.
        const rows = await repos.settings.listLevels();
        for (const key of keys) {
          const current = rows.workspace.find((row) => row.key === key);
          if ((current?.version ?? 0) !== versions[key]) return conflict();
        }
        // Keys in registry order, so two section rollbacks take row locks in the same order.
        for (const { key, after } of plan) {
          const current = rows.workspace.find((row) => row.key === key);
          const now = RUNTIME_SETTINGS[key].schema.safeParse(current?.value).data ?? null;
          if (after === now) continue;
          const applied = await applyIn(repos, {
            level: 'workspace',
            key,
            version: versions[key] ?? 0,
            after,
            actor,
            source,
            note: { rollback_before: before },
            policyChecked: true,
          });
          if (!applied.ok) return applied;
          changed.push(key);
        }
        return settlePolicy(repos, policyOrgId, rows, changed);
      });
      if (!result.ok) return result;
      cache.invalidate(workspaceId());
      log.info(
        { section, before, keys: changed, workspaceId: workspaceId() },
        'runtime settings rolled back',
      );
      return ok(keys.map((key) => effective(key, result.value)));
    },
    async exportDocument(): Promise<SettingsDocument> {
      const runtime: Partial<Record<RuntimeSettingKey, number | null>> = {};
      for (const { key, value } of ownValues(await readRows(), RuntimeSettingKey.options)) {
        runtime[key] = value;
      }
      return { relay_settings: 1, runtime };
    },
    async importDocument(
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ): Promise<Result<SettingsImportResult>> {
      if (!allows(actor)) return denied();
      const parsed = SettingsImport.safeParse(body);
      if (!parsed.success) {
        return fail(
          'invalid_request',
          'Send {document: {relay_settings: 1, runtime: {key: whole number or null}}, apply}',
        );
      }
      const { document, apply, versions } = parsed.data;
      for (const key of RuntimeSettingKey.options) {
        const value = document.runtime[key];
        if (
          value !== undefined &&
          value !== null &&
          !RUNTIME_SETTINGS[key].schema.safeParse(value).success
        ) {
          return fail('invalid_request', `${key} is outside its allowed range`);
        }
      }
      if (!apply) {
        const plan = importPlan(await readRows(), document);
        return ok({ applied: false, changes: plan.changes, versions: plan.versions });
      }
      const named = RuntimeSettingKey.options.filter((k) => document.runtime[k] !== undefined);
      if (versions === undefined || named.some((k) => versions[k] === undefined)) {
        return fail(
          'invalid_request',
          `versions must name every key in the document: ${named.join(', ')}`,
        );
      }
      const source = auditSourceOf(actor, trail.requestId, trail.traceId);
      const result = await uow.transaction(
        async (
          repos,
        ): Promise<Result<{ rows: SettingRows; plan: ReturnType<typeof importPlan> }>> => {
          const policyOrgId = named.some((k) => RUNTIME_SETTINGS[k].section === 'security')
            ? await repos.settings.lockSessionPolicy()
            : undefined;
          const rows = await repos.settings.listLevels();
          const plan = importPlan(rows, document);
          // Under the lock: every key must still be at the version the caller saw.
          if (plan.keys.some((k) => plan.versions[k] !== versions[k])) return conflict();
          if (plan.changes.some(({ key }) => !writable('workspace', key, actor))) return denied();
          // Registry order, so two imports or rollbacks take row locks in the same order.
          for (const { key, version, after } of plan.changes) {
            const applied = await applyIn(repos, {
              level: 'workspace',
              key,
              version,
              after,
              actor,
              source,
              note: { imported: true },
              policyChecked: true,
            });
            if (!applied.ok) return applied;
          }
          const settled = await settlePolicy(
            repos,
            policyOrgId,
            rows,
            plan.changes.map((c) => c.key),
          );
          return settled.ok ? ok({ rows: settled.value, plan }) : settled;
        },
      );
      if (!result.ok) return result;
      cache.invalidate(workspaceId());
      const { plan, rows } = result.value;
      log.info(
        { keys: plan.changes.map((c) => c.key), workspaceId: workspaceId() },
        'runtime settings imported',
      );
      return ok({
        applied: true,
        changes: plan.changes,
        versions: importPlan(rows, document).versions,
      });
    },
    putOrg(
      key: RuntimeSettingKey,
      body: unknown,
      actor: Actor | undefined,
      log: Logger,
      trail: AuthTrail,
    ) {
      // Keys belong to one workspace, so only a person can set what the whole org inherits.
      if (!allows(actor) || actor.kind !== 'session') return Promise.resolve(denied());
      return write('org', key, body, actor, log, trail);
    },
  };
}
