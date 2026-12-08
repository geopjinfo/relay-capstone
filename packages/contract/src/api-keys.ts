import { z } from 'zod';
import { Timestamp } from './common.js';
import { Tenant } from './secret-bindings.js';

/**
 * What an API key may do (REQ-212). Read and write are split per resource, and deciding an
 * approval is its own scope, so a CI key that triggers runs can't approve its own gates. The
 * `api_keys_scopes_check` constraint in migration 0039 lists the same set (a test checks).
 */
export const API_KEY_SCOPES = [
  'workflows:read',
  'workflows:write',
  'runs:read',
  'runs:write',
  'approvals:read',
  'approvals:decide',
  'settings:manage',
] as const;
export const ApiKeyScope = z.enum(API_KEY_SCOPES);
export type ApiKeyScope = z.infer<typeof ApiKeyScope>;

/** Key environments: `live` keys are minted under the production profile, `test` keys otherwise. */
export const API_KEY_ENVS = ['live', 'test'] as const;
export type ApiKeyEnv = (typeof API_KEY_ENVS)[number];

/** `POST /api-keys` (REQ-212). A repeated scope is stored once; `expires_at` must be ahead. */
export const CreateApiKeyRequest = z.strictObject({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(ApiKeyScope)
    .min(1)
    .max(API_KEY_SCOPES.length * 2),
  expires_at: Timestamp.nullish(),
  /**
   * RELAY_SECRET_BINDINGS (REQ-384): the tenant whose runs this key starts. Fixed for the key's
   * life, so a run's tenant always names who could have started it.
   */
  tenant: Tenant.optional(),
});
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequest>;

// Bounded, so a 404 can't echo an arbitrarily long id back.
export const ApiKeyParams = z.strictObject({ keyId: z.string().min(1).max(64) });
export type ApiKeyParams = z.infer<typeof ApiKeyParams>;

/** A key as listed: never the key itself, only its display prefix. */
export const ApiKey = z.strictObject({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(ApiKeyScope),
  created_at: Timestamp,
  expires_at: Timestamp.nullable(),
  revoked_at: Timestamp.nullable(),
  last_used_at: Timestamp.nullable(),
  /** Present only for a key that carries a tenant (REQ-384). */
  tenant: z.string().optional(),
});
export type ApiKey = z.infer<typeof ApiKey>;

/** The create answer: the one time the whole key is sent. It can't be read back later. */
export const CreatedApiKey = ApiKey.extend({ key: z.string() });
export type CreatedApiKey = z.infer<typeof CreatedApiKey>;

export const ApiKeyList = z.strictObject({ api_keys: z.array(ApiKey) });
export type ApiKeyList = z.infer<typeof ApiKeyList>;
