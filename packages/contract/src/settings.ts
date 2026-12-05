import * as z from 'zod/mini';
import { AUDIT_ACTOR_TYPES } from './audit.js';
import { RELAY_PROFILES } from './relay-profiles.js';

export const RuntimeSettingKey = z.enum(['hook_ip', 'hook_workflow', 'api_key']);
export type RuntimeSettingKey = z.infer<typeof RuntimeSettingKey>;

const quotaBounds = { min: 1, max: 1_000_000 } as const;

export const SETTING_LEVELS = ['org', 'workspace'] as const;
export type SettingLevel = (typeof SETTING_LEVELS)[number];

const quota = <Key extends RuntimeSettingKey, Env extends string>(
  key: Key,
  env: Env,
  defaultValue: number,
  workspaceOverride: boolean,
) => ({
  key,
  schema: z.int().check(z.minimum(quotaBounds.min), z.maximum(quotaBounds.max)),
  bounds: quotaBounds,
  default: defaultValue,
  env,
  scope: 'workspace' as const,
  levels: SETTING_LEVELS,
  workspace_override: workspaceOverride,
});

// Public request quotas only. Credentials belong in the secrets store.
export const RUNTIME_SETTINGS = {
  // The per-address limit guards ingress every workspace shares, so an org value is binding.
  hook_ip: quota('hook_ip', 'RELAY_RATE_HOOK_IP', 300, false),
  hook_workflow: quota('hook_workflow', 'RELAY_RATE_HOOK_WORKFLOW', 600, true),
  api_key: quota('api_key', 'RELAY_RATE_API_KEY', 600, true),
} as const;

export const SETTING_SOURCES = ['env', 'workspace', 'org', 'default'] as const;
export type SettingSource = (typeof SETTING_SOURCES)[number];

/** What a setting's definition says about where it may be set (REQ-450). */
export interface SettingInheritance {
  readonly default: number;
  readonly levels: readonly SettingLevel[];
  readonly workspace_override: boolean;
}

/**
 * The effective value and where it came from (REQ-450). Env always wins. A workspace value beats
 * the org's only where the setting allows it; otherwise it fills in while the org has none.
 * Values passed in are already validated; undefined means not set at that level.
 */
export function resolveSetting(
  def: SettingInheritance,
  values: { readonly env?: number; readonly org?: number; readonly workspace?: number },
): { readonly value: number; readonly source: SettingSource } {
  if (values.env !== undefined) return { value: values.env, source: 'env' };
  const org = def.levels.includes('org') ? values.org : undefined;
  const workspace = def.levels.includes('workspace') ? values.workspace : undefined;
  const order = def.workspace_override
    ? ([
        ['workspace', workspace],
        ['org', org],
      ] as const)
    : ([
        ['org', org],
        ['workspace', workspace],
      ] as const);
  for (const [source, value] of order) {
    if (value !== undefined) return { value, source };
  }
  return { value: def.default, source: 'default' };
}

/**
 * One connection per provider: a workspace's own connection replaces the org's for the same
 * provider (REQ-450). Within a level the first in input order wins, so callers sort first.
 */
export function pickByProvider<
  T extends { readonly provider: string; readonly level: SettingLevel },
>(items: readonly T[]): Map<string, T> {
  const picked = new Map<string, T>();
  for (const item of items) {
    const held = picked.get(item.provider);
    if (held === undefined || (held.level === 'org' && item.level === 'workspace')) {
      picked.set(item.provider, item);
    }
  }
  return picked;
}

export const SettingKey = z.enum([...RuntimeSettingKey.options, 'profile', 'rate_window_seconds']);
export type SettingKey = z.infer<typeof SettingKey>;
export const SettingParams = z.object({ key: SettingKey });
export const OrgSettingParams = z.object({ key: RuntimeSettingKey });
export const SettingWrite = z.strictObject({
  version: z.int().check(z.minimum(0), z.maximum(2_147_483_647)),
  // Null clears the value at this level, so the next level down applies again.
  value: z.nullable(z.int()),
});
export type SettingWrite = z.infer<typeof SettingWrite>;

export const WorkspaceSetting = z.object({
  key: RuntimeSettingKey,
  scope: z.literal('workspace'),
  value: z.int(),
  source: z.enum(SETTING_SOURCES),
  levels: z.array(z.enum(SETTING_LEVELS)),
  workspace_override: z.boolean(),
  readonly: z.boolean(),
  // The workspace's own row; null value means it inherits.
  version: z.int().check(z.nonnegative()),
  workspace_value: z.nullable(z.int()),
  changed_by: z.nullable(z.string()),
  changed_at: z.nullable(z.iso.datetime()),
  org_value: z.nullable(z.int()),
  org_version: z.int().check(z.nonnegative()),
  org_changed_by: z.nullable(z.string()),
  org_changed_at: z.nullable(z.iso.datetime()),
});
export type WorkspaceSetting = z.infer<typeof WorkspaceSetting>;

const BootSetting = z.object({
  key: z.enum(['profile', 'rate_window_seconds']),
  scope: z.literal('boot'),
  value: z.union([z.enum(RELAY_PROFILES), z.int()]),
  source: z.enum(['env', 'default']),
  readonly: z.literal(true),
});
export type BootSetting = z.infer<typeof BootSetting>;

export const Setting = z.discriminatedUnion('scope', [WorkspaceSetting, BootSetting]);
export const SettingsList = z.array(Setting);

const SettingVersion = z.int().check(z.minimum(0), z.maximum(2_147_483_647));

/** One version of a workspace value, read from the audit trail (REQ-444). */
export const SettingHistoryEntry = z.object({
  version: z.int().check(z.minimum(1)),
  // Null means unset at the workspace level, so the org value or default applied.
  before: z.nullable(z.int()),
  after: z.nullable(z.int()),
  actor_type: z.enum(AUDIT_ACTOR_TYPES),
  actor_id: z.nullable(z.string()),
  at: z.iso.datetime(),
  rollback_to: z.nullable(z.int()),
  rollback_before: z.nullable(z.iso.datetime()),
});
export type SettingHistoryEntry = z.infer<typeof SettingHistoryEntry>;

export const SettingHistory = z.object({
  key: RuntimeSettingKey,
  entries: z.array(SettingHistoryEntry),
  // Older versions exist past the page limit.
  truncated: z.boolean(),
});
export type SettingHistory = z.infer<typeof SettingHistory>;

export const RuntimeSettingParams = z.object({ key: RuntimeSettingKey });

export const SettingRollback = z.strictObject({
  to_version: z.int().check(z.minimum(1), z.maximum(2_147_483_647)),
  version: SettingVersion,
});
export type SettingRollback = z.infer<typeof SettingRollback>;

export const SettingsRollback = z.strictObject({
  before: z.iso.datetime(),
  // Every runtime key, so a key added later can't be left out and fail as a conflict.
  versions: z.record(RuntimeSettingKey, SettingVersion),
});
export type SettingsRollback = z.infer<typeof SettingsRollback>;

export const WorkspaceSettingsList = z.array(WorkspaceSetting);
