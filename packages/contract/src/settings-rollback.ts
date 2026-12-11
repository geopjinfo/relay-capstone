import * as z from 'zod/mini';
import { RuntimeSettingKey } from './settings.js';

// Request schemas the api parses. The console imports only their types, so z.record and the
// strict objects never reach its bundle, where zod's shared module would carry them into the
// first load (REQ-088, REQ-444).
const SettingVersion = z.int().check(z.minimum(0), z.maximum(2_147_483_647));

// Named key by key rather than as a record, so the OpenAPI document lists the keys and the SDK
// types them instead of `{ [key: string]: number }` (#388). The `satisfies` keeps it in step
// with RuntimeSettingKey.
const versionShape = {
  hook_ip: z.optional(SettingVersion),
  hook_workflow: z.optional(SettingVersion),
  api_key: z.optional(SettingVersion),
  session_idle_minutes: z.optional(SettingVersion),
  session_absolute_hours: z.optional(SettingVersion),
  require_totp_for_admins: z.optional(SettingVersion),
  publish_requires_review: z.optional(SettingVersion),
} satisfies Record<RuntimeSettingKey, unknown>;
const SettingVersions = z.strictObject(versionShape);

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
  versions: SettingVersions,
});
export type SettingsRollback = z.infer<typeof SettingsRollback>;

const SettingValues = z.partialRecord(RuntimeSettingKey, z.nullable(z.int()));

// A workspace's own runtime values (REQ-445); null means it inherits.
export const SettingsDocument = z.strictObject({
  relay_settings: z.literal(1),
  runtime: SettingValues,
});
export type SettingsDocument = z.infer<typeof SettingsDocument>;

export const SettingsImport = z.strictObject({
  document: SettingsDocument,
  apply: z.boolean(),
  // The observed version of every key in the document; required to apply.
  versions: z.optional(SettingVersions),
});
export type SettingsImport = z.infer<typeof SettingsImport>;

export const SettingsImportChange = z.object({
  key: RuntimeSettingKey,
  before: z.nullable(z.int()),
  after: z.nullable(z.int()),
  version: SettingVersion,
});
export const SettingsImportResult = z.object({
  applied: z.boolean(),
  changes: z.array(SettingsImportChange),
  versions: SettingVersions,
});
export type SettingsImportResult = z.infer<typeof SettingsImportResult>;
