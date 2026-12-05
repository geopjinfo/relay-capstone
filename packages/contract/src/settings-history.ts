import * as z from 'zod/mini';
import { RuntimeSettingKey, WorkspaceSetting } from './settings.js';

// History and rollback live apart from settings.ts, which the console bundles: these schemas are
// api-side only and would otherwise grow its initial JS (REQ-088).
const SettingVersion = z.int().check(z.minimum(0), z.maximum(2_147_483_647));

/** One version of a workspace value, read from the audit trail (REQ-444). */
export const SettingHistoryEntry = z.object({
  version: z.int().check(z.minimum(1)),
  // Null means unset at the workspace level, so the org value or default applied.
  before: z.nullable(z.int()),
  after: z.nullable(z.int()),
  // Spelled out, not imported from audit.ts: that module pulls full zod into the console bundle.
  // A contract test holds the two lists equal.
  actor_type: z.enum(['user', 'api_key', 'demo_token', 'system']),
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
  section: z.enum(['limits', 'security']),
  before: z.iso.datetime(),
  // The observed version of each setting in the section; the api checks every one is named.
  versions: z.partialRecord(RuntimeSettingKey, SettingVersion),
});
export type SettingsRollback = z.infer<typeof SettingsRollback>;

export const WorkspaceSettingsList = z.array(WorkspaceSetting);
