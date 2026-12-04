import * as z from 'zod/mini';
import { RELAY_PROFILES } from './relay-profiles.js';

export const RuntimeSettingKey = z.enum(['hook_ip', 'hook_workflow', 'api_key']);
export type RuntimeSettingKey = z.infer<typeof RuntimeSettingKey>;

const quotaBounds = { min: 1, max: 1_000_000 } as const;

const quota = <Key extends RuntimeSettingKey, Env extends string>(
  key: Key,
  env: Env,
  defaultValue: number,
) => ({
  key,
  schema: z.int().check(z.minimum(quotaBounds.min), z.maximum(quotaBounds.max)),
  bounds: quotaBounds,
  default: defaultValue,
  env,
  scope: 'workspace' as const,
});

// Public request quotas only. Credentials belong in the secrets store.
export const RUNTIME_SETTINGS = {
  hook_ip: quota('hook_ip', 'RELAY_RATE_HOOK_IP', 300),
  hook_workflow: quota('hook_workflow', 'RELAY_RATE_HOOK_WORKFLOW', 600),
  api_key: quota('api_key', 'RELAY_RATE_API_KEY', 600),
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
