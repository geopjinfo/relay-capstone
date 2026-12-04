import * as z from 'zod/mini';
import { RELAY_PROFILES } from './relay-profiles.js';

export const RuntimeSettingKey = z.enum([
  'hook_ip',
  'hook_workflow',
  'api_key',
  'session_idle_minutes',
  'session_absolute_hours',
  'require_totp_for_admins',
]);
export type RuntimeSettingKey = z.infer<typeof RuntimeSettingKey>;

const quotaBounds = { min: 1, max: 1_000_000 } as const;

const numericSetting = <Key extends RuntimeSettingKey, Env extends string>(
  key: Key,
  env: Env,
  defaultValue: number,
  bounds: { readonly min: number; readonly max: number },
  section: 'limits' | 'security',
) => ({
  key,
  schema: z.int().check(z.minimum(bounds.min), z.maximum(bounds.max)),
  bounds,
  default: defaultValue,
  env,
  scope: 'workspace' as const,
  section,
});

// Public policy values only. Credentials belong in the secrets store.
export const RUNTIME_SETTINGS = {
  hook_ip: numericSetting('hook_ip', 'RELAY_RATE_HOOK_IP', 300, quotaBounds, 'limits'),
  hook_workflow: numericSetting(
    'hook_workflow',
    'RELAY_RATE_HOOK_WORKFLOW',
    600,
    quotaBounds,
    'limits',
  ),
  api_key: numericSetting('api_key', 'RELAY_RATE_API_KEY', 600, quotaBounds, 'limits'),
  session_idle_minutes: numericSetting(
    'session_idle_minutes',
    'RELAY_SESSION_IDLE_MINUTES',
    30,
    { min: 5, max: 1_440 },
    'security',
  ),
  session_absolute_hours: numericSetting(
    'session_absolute_hours',
    'RELAY_SESSION_ABSOLUTE_HOURS',
    12,
    { min: 1, max: 720 },
    'security',
  ),
  require_totp_for_admins: numericSetting(
    'require_totp_for_admins',
    'RELAY_REQUIRE_TOTP_FOR_ADMINS',
    0,
    { min: 0, max: 1 },
    'security',
  ),
} as const;

export const SettingKey = z.enum([...RuntimeSettingKey.options, 'profile', 'rate_window_seconds']);
export type SettingKey = z.infer<typeof SettingKey>;
export const SettingParams = z.object({ key: SettingKey });
export const SettingWrite = z.strictObject({
  version: z.int().check(z.minimum(0), z.maximum(2_147_483_647)),
  value: z.int(),
});
export type SettingWrite = z.infer<typeof SettingWrite>;

export const WorkspaceSetting = z.object({
  key: RuntimeSettingKey,
  scope: z.literal('workspace'),
  value: z.int(),
  source: z.enum(['env', 'database', 'default']),
  readonly: z.boolean(),
  version: z.int().check(z.nonnegative()),
  changed_by: z.nullable(z.string()),
  changed_at: z.nullable(z.iso.datetime()),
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
