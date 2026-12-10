import * as z from 'zod/mini';
import { RELAY_PROFILES } from './relay-profiles.js';

export const RuntimeSettingKey = z.enum([
  'hook_ip',
  'hook_workflow',
  'api_key',
  'session_idle_minutes',
  'session_absolute_hours',
  'require_totp_for_admins',
  'publish_requires_review',
]);
export type RuntimeSettingKey = z.infer<typeof RuntimeSettingKey>;

const quotaBounds = { min: 1, max: 1_000_000 } as const;

export const SETTING_LEVELS = ['org', 'workspace'] as const;
export type SettingLevel = (typeof SETTING_LEVELS)[number];

const numericSetting = <Key extends RuntimeSettingKey, Env extends string>(
  key: Key,
  env: Env,
  defaultValue: number,
  bounds: { readonly min: number; readonly max: number },
  section: 'limits' | 'security',
  workspaceOverride: boolean,
) => ({
  key,
  schema: z.int().check(z.minimum(bounds.min), z.maximum(bounds.max)),
  bounds,
  default: defaultValue,
  env,
  scope: 'workspace' as const,
  section,
  levels: SETTING_LEVELS,
  workspace_override: workspaceOverride,
});

// Public policy values only. Credentials belong in the secrets store.
export const RUNTIME_SETTINGS = {
  // The per-address limit guards ingress every workspace shares, so an org value is binding.
  hook_ip: numericSetting('hook_ip', 'RELAY_RATE_HOOK_IP', 300, quotaBounds, 'limits', false),
  hook_workflow: numericSetting(
    'hook_workflow',
    'RELAY_RATE_HOOK_WORKFLOW',
    600,
    quotaBounds,
    'limits',
    true,
  ),
  api_key: numericSetting('api_key', 'RELAY_RATE_API_KEY', 600, quotaBounds, 'limits', true),
  session_idle_minutes: numericSetting(
    'session_idle_minutes',
    'RELAY_SESSION_IDLE_MINUTES',
    30,
    { min: 5, max: 1_440 },
    'security',
    true,
  ),
  session_absolute_hours: numericSetting(
    'session_absolute_hours',
    'RELAY_SESSION_ABSOLUTE_HOURS',
    12,
    { min: 1, max: 720 },
    'security',
    true,
  ),
  require_totp_for_admins: numericSetting(
    'require_totp_for_admins',
    'RELAY_REQUIRE_TOTP_FOR_ADMINS',
    0,
    { min: 0, max: 1 },
    'security',
    false,
  ),
  // 1: publish needs an approved draft review by someone other than its requester (REQ-591).
  publish_requires_review: numericSetting(
    'publish_requires_review',
    'RELAY_PUBLISH_REQUIRES_REVIEW',
    0,
    { min: 0, max: 1 },
    'security',
    true,
  ),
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

// In the order the Limits screen lists them (REQ-442).
export const LIMIT_KEYS = [
  'hook_ip',
  'hook_workflow',
  'api_key',
  'rate_window_seconds',
  'max_ready_jobs',
  'max_body_bytes',
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

export const Limit = z.object({
  key: z.enum(LIMIT_KEYS),
  value: z.int(),
  unit: z.enum(['requests', 'seconds', 'jobs', 'bytes']),
  source: z.enum(SETTING_SOURCES),
  // The env variable that sets it; null for one fixed in code.
  env: z.nullable(z.string()),
  // The feature flag that turns it on; null when it always applies.
  flag: z.nullable(z.string()),
  enforced: z.boolean(),
  // Whether PUT /settings/runtime/{key} can change it in this workspace.
  editable: z.boolean(),
});
export type Limit = z.infer<typeof Limit>;

const requestCount = z.int().check(z.minimum(quotaBounds.min), z.maximum(quotaBounds.max));
// A signed-in user's requests a window, set only in env (REQ-787).
export const SessionRequestLimit = z.object({
  value: requestCount,
  unit: z.literal('requests'),
  env: z.literal('RELAY_RATE_SESSION'),
});
// The request workspace's org: its bucket's limit and each key's, as the limiter holds them (REQ-756, REQ-780).
export const OrgRequestLimits = z.object({
  requests_per_window: requestCount,
  api_key_requests_per_window: requestCount,
});
// `session` and `org` are there only in multi mode with RELAY_RATE_LIMITS on, where they apply.
export const LimitsList = z.object({
  limits: z.array(Limit),
  session: z.optional(SessionRequestLimit),
  org: z.optional(OrgRequestLimits),
});
export type LimitsList = z.infer<typeof LimitsList>;
