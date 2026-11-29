import { z } from 'zod';

/**
 * What an API key may do (REQ-212). Read and write are split per resource, and deciding an
 * approval is its own scope, so a CI key that triggers runs can't approve its own gates. The
 * `api_keys_scopes_check` constraint in migration 0004 lists the same set (a test checks).
 */
export const API_KEY_SCOPES = [
  'workflows:read',
  'workflows:write',
  'runs:read',
  'runs:write',
  'approvals:read',
  'approvals:decide',
] as const;
export const ApiKeyScope = z.enum(API_KEY_SCOPES);
export type ApiKeyScope = z.infer<typeof ApiKeyScope>;

/** Key environments: `live` keys are minted under the production profile, `test` keys otherwise. */
export const API_KEY_ENVS = ['live', 'test'] as const;
export type ApiKeyEnv = (typeof API_KEY_ENVS)[number];
