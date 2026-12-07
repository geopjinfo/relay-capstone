import { z } from 'zod';
import { JsonObject, Timestamp } from './common.js';
import { SECRET_NAME_PATTERN } from './secrets.js';

// Integrations imported from OpenAPI specs (REQ-493 part two). Production profile only, behind
// RELAY_OPENAPI_IMPORT.

export const IntegrationName = z
  .string()
  .regex(SECRET_NAME_PATTERN, 'must be a letter, then letters, digits or _ (at most 64)');

/** The importer's own cap is 16 MB of UTF-8; this bounds the JSON string before it runs. */
export const INTEGRATION_SPEC_MAX_CHARS = 16 * 1024 * 1024;

export const IntegrationParams = z.strictObject({ name: IntegrationName });
export const IntegrationOperationParams = z.strictObject({
  name: IntegrationName,
  operation_id: z.string().regex(/^[A-Za-z0-9_]{1,120}$/, 'must be an imported operation id'),
});

/** The longest spec URL a put takes, both as sent and as stored once normalised. */
export const INTEGRATION_URL_MAX_CHARS = 2048;

/**
 * The URL as a version stores and audits it: scheme, host and path after WHATWG normalisation, so
 * a signed link's query or fragment never is; null when it isn't an https URL without credentials.
 */
export function integrationSourceUrl(url: string): string | null {
  const u = URL.parse(url);
  if (u === null || u.protocol !== 'https:' || u.username !== '' || u.password !== '') return null;
  return `${u.origin}${u.pathname}`;
}

/** An https URL without credentials in it; the api fetches it once, through the SSRF guard. */
export const IntegrationSpecUrl = z
  .string()
  .max(INTEGRATION_URL_MAX_CHARS)
  .refine((v) => integrationSourceUrl(v) !== null, {
    error: 'must be an https URL with no user name or password in it',
  })
  // Percent-encoding can make the stored form several times longer than what was sent.
  .refine((v) => (integrationSourceUrl(v)?.length ?? 0) <= INTEGRATION_URL_MAX_CHARS, {
    error: `must be at most ${String(INTEGRATION_URL_MAX_CHARS)} characters once normalised`,
  });

export const PutIntegrationRequest = z.union(
  [
    z.strictObject({
      spec: z
        .string()
        .min(1)
        .max(INTEGRATION_SPEC_MAX_CHARS)
        .describe('The OpenAPI 3.0 or 3.1 document, as JSON or YAML text'),
    }),
    z.strictObject({
      url: IntegrationSpecUrl.describe(
        'Where to fetch the spec: https, no redirects followed, at most 16 MB, public addresses only',
      ),
    }),
  ],
  { error: 'send exactly one of spec (the text) or url' },
);
export type PutIntegrationRequest = z.infer<typeof PutIntegrationRequest>;

export const INTEGRATION_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;

export const IntegrationOperationSummary = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  method: z.enum(INTEGRATION_METHODS),
  path: z.string(),
});

export const SkippedOperation = z.strictObject({
  operation: z.string(),
  reason: z.string(),
  message: z.string(),
});

export const IntegrationSummary = z.strictObject({
  name: IntegrationName,
  current_version: z.number().int().min(1),
  title: z.string(),
  api_version: z.string(),
  operation_count: z.number().int().min(0),
  updated_at: Timestamp,
});
export type IntegrationSummary = z.infer<typeof IntegrationSummary>;

export const IntegrationVersion = z.strictObject({
  version: z.number().int().min(1),
  spec_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Where the spec was fetched from, without its query or fragment; null when it was sent inline. */
  source_url: z.string().nullable(),
  operation_count: z.number().int().min(0),
  created_at: Timestamp,
});

export const Integration = IntegrationSummary.extend({
  openapi: z.string(),
  source_url: z.string().nullable(),
  servers: z.array(z.string()),
  operations: z.array(IntegrationOperationSummary),
  skipped: z.array(SkippedOperation),
  warnings: z.array(z.string()),
  versions: z.array(IntegrationVersion),
});
export type Integration = z.infer<typeof Integration>;

export const IntegrationList = z.strictObject({ integrations: z.array(IntegrationSummary) });
export type IntegrationList = z.infer<typeof IntegrationList>;

const Schema = z.union([JsonObject, z.boolean()]);

/**
 * One operation of an integration's current version. The full schemas (with `defs`) are for the
 * builder and docs; a step checks values only with `params_check` and `output_check`, in the
 * input_schema grammar (D-1292).
 */
export const IntegrationOperation = IntegrationOperationSummary.extend({
  integration: IntegrationName,
  version: z.number().int().min(1),
  params_schema: JsonObject,
  output_schema: Schema,
  params_check: JsonObject,
  output_check: JsonObject,
  defs: z.record(z.string(), Schema),
});
export type IntegrationOperation = z.infer<typeof IntegrationOperation>;
