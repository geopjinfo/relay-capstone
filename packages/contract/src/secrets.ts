import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';

/**
 * A secret's name (REQ-223): a letter, then letters, digits and `_`, at most 64 characters, the
 * shape an environment variable has. The `secrets_name_check` constraint in migration 0016 is
 * the same pattern.
 */
export const SECRET_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const SecretName = z
  .string()
  .regex(SECRET_NAME_PATTERN, 'must be a letter, then letters, digits or _ (at most 64)');

/** The largest value one version holds, in UTF-16 code units (what zod's max counts). */
export const SECRET_VALUE_MAX = 16_384;

export const SecretParams = z.strictObject({ name: SecretName });
export type SecretParams = z.infer<typeof SecretParams>;

export const SecretVersionParams = z.strictObject({
  name: SecretName,
  version: QueryInt.pipe(z.int().min(1).max(2_147_483_647)),
});
export type SecretVersionParams = z.infer<typeof SecretVersionParams>;

/** `PUT /secrets/{name}`: a new version holding `value`; earlier versions stay as they are. */
export const PutSecretRequest = z.strictObject({
  value: z.string().min(1).max(SECRET_VALUE_MAX),
});
export type PutSecretRequest = z.infer<typeof PutSecretRequest>;

export const SECRET_STATUSES = ['active', 'revoked'] as const;

/** One version as the api shows it: never the value, which is write-only. */
export const SecretVersion = z.strictObject({
  name: z.string(),
  version: z.int().min(1),
  status: z.enum(SECRET_STATUSES),
  created_at: Timestamp,
  revoked_at: Timestamp.nullable(),
});
export type SecretVersion = z.infer<typeof SecretVersion>;

/** `GET /secrets/{name}`: every version, newest first. */
export const Secret = z.strictObject({
  name: z.string(),
  current_version: z
    .int()
    .min(1)
    .nullable()
    .describe('Newest active version; null when all are revoked'),
  versions: z.array(SecretVersion),
});
export type Secret = z.infer<typeof Secret>;

export const SecretSummary = z.strictObject({
  name: z.string(),
  current_version: z.int().min(1).nullable(),
  versions: z.int().min(1),
  updated_at: Timestamp,
});
export type SecretSummary = z.infer<typeof SecretSummary>;

/** `GET /secrets`: every name in the workspace, by name. */
export const SecretList = z.strictObject({ secrets: z.array(SecretSummary) });
export type SecretList = z.infer<typeof SecretList>;
