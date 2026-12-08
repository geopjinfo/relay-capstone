import { z } from 'zod';
import { JsonObject, QueryInt, Timestamp } from './common.js';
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
/** `?version=` reads a pinned version, as a step that names one does (REQ-494). */
export const IntegrationOperationQuery = z.strictObject({
  version: QueryInt.pipe(z.int().min(1)).optional(),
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
  /** The spec's tags for the operation, for search (REQ-494). */
  tags: z.array(z.string()),
});

/** The connection types an imported security scheme can be carried by (REQ-494, D-1511). */
export const INTEGRATION_AUTH_CONNECTION_TYPES = [
  'bearer',
  'basic',
  'api_key',
  'oauth2_client_credentials',
  'oauth2_authorization_code',
] as const;
const AuthConnectionType = z.enum(INTEGRATION_AUTH_CONNECTION_TYPES);

/**
 * A spec's security scheme as a connection could carry it. Spec text: a URL here is only ever a
 * suggestion shown to an admin, and a connection's own allowed origins decide where it is sent.
 */
export const IntegrationAuthScheme = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bearer'), connection_types: z.tuple([z.literal('bearer')]) }),
  z.strictObject({ kind: z.literal('basic'), connection_types: z.tuple([z.literal('basic')]) }),
  z.strictObject({
    kind: z.literal('api_key'),
    connection_types: z.tuple([z.literal('api_key')]),
    header: z.string(),
  }),
  z.strictObject({
    kind: z.literal('oauth2'),
    connection_types: z.array(AuthConnectionType),
    client_credentials: z.strictObject({ token_url: z.string().optional() }).optional(),
    authorization_code: z
      .strictObject({ token_url: z.string().optional(), authorization_url: z.string().optional() })
      .optional(),
    scopes: z.array(z.string()),
  }),
  z.strictObject({
    kind: z.literal('unsupported'),
    connection_types: z.tuple([]),
    reason: z.string(),
  }),
]);
export type IntegrationAuthScheme = z.infer<typeof IntegrationAuthScheme>;

/**
 * Security schemes in spec order; null for a version imported before they were kept (auth
 * unknown). A list rather than a map, so a scheme named like `__proto__` survives every parser.
 */
const AuthSchemes = z
  .array(z.strictObject({ name: z.string(), scheme: IntegrationAuthScheme }))
  .nullable();

export const SkippedOperation = z.strictObject({
  operation: z.string(),
  reason: z.string(),
  message: z.string(),
});

/** The largest mark file the api keeps, in UTF-8 bytes, before and after sanitising (REQ-511). */
export const INTEGRATION_MARK_MAX_BYTES = 32 * 1024;

/**
 * An uploaded mark (REQ-511). The files are at `/integrations/{name}/mark/light.svg` and
 * `dark.svg`; `sha256` changes with them, so a URL carrying it can be cached.
 */
export const IntegrationMark = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** False when only a light file was sent; `dark.svg` then serves the light one. */
  has_dark: z.boolean(),
});
export type IntegrationMark = z.infer<typeof IntegrationMark>;

export const IntegrationSummary = z.strictObject({
  name: IntegrationName,
  current_version: z.number().int().min(1),
  title: z.string(),
  api_version: z.string(),
  operation_count: z.number().int().min(0),
  updated_at: Timestamp,
  /** Left out when no mark was uploaded. */
  mark: IntegrationMark.optional(),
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
  auth_schemes: AuthSchemes,
  operations: z.array(IntegrationOperationSummary),
  skipped: z.array(SkippedOperation),
  warnings: z.array(z.string()),
  versions: z.array(IntegrationVersion),
});
export type Integration = z.infer<typeof Integration>;

export const IntegrationList = z.strictObject({ integrations: z.array(IntegrationSummary) });
export type IntegrationList = z.infer<typeof IntegrationList>;

// SVG text as uploaded. The api counts its bytes and refuses an oversized file as invalid_mark,
// naming the field; the route's body limit bounds what reaches it.
const MarkFile = z.string().min(1);

export const PutIntegrationMarkRequest = z.strictObject({
  light: MarkFile,
  /** For dark themes; left out or null, the light file serves both. */
  dark: MarkFile.nullable().optional(),
});
export type PutIntegrationMarkRequest = z.infer<typeof PutIntegrationMarkRequest>;

/** `?v=` is the mark's sha256 as a summary gave it; a match lets the browser keep the file. */
export const IntegrationMarkQuery = z.strictObject({
  v: z.string().max(64).optional(),
});

const Schema = z.union([JsonObject, z.boolean()]);

/**
 * One operation of an integration's current version. The full schemas (with `defs`) are for the
 * builder and docs; a step checks values only with `params_check` and `output_check`, in the
 * input_schema grammar (D-1292).
 */
export const IntegrationOperation = IntegrationOperationSummary.extend({
  integration: IntegrationName,
  version: z.number().int().min(1),
  servers: z.array(z.string()),
  /**
   * Alternatives by scheme name (`[]` needs no auth), or null when the operation needs auth no
   * supported scheme can carry. Left out for a version imported before auth was kept.
   */
  security: z.array(z.array(z.string())).nullable().optional(),
  /** The schemes `security` names, the same entries as the integration's `auth_schemes`. */
  auth_schemes: AuthSchemes,
  params_schema: JsonObject,
  output_schema: Schema,
  params_check: JsonObject,
  output_check: JsonObject,
  defs: z.record(z.string(), Schema),
});
export type IntegrationOperation = z.infer<typeof IntegrationOperation>;

/** `GET /integrations/{name}/diff` query (REQ-495): the two versions to compare. */
export const IntegrationDiffQuery = z.strictObject({
  from: QueryInt.pipe(z.int().min(1))
    .optional()
    .describe('The older version; default the version before `to`'),
  to: QueryInt.pipe(z.int().min(1))
    .optional()
    .describe('The newer version; default the current one'),
});
export type IntegrationDiffQuery = z.infer<typeof IntegrationDiffQuery>;

export const INTEGRATION_CHANGE_KINDS = [
  'endpoint_changed',
  'auth_changed',
  'type_changed',
  'values_changed',
  'property_added',
  'property_removed',
  'required_changed',
  'closed_changed',
  'bound_changed',
  'format_changed',
  'deprecated',
  'composition_changed',
  'not_compared',
] as const;

export const IntegrationSchemaChange = z.strictObject({
  where: z
    .enum(['endpoint', 'params', 'output'])
    .describe('params is what a step sends, output what it reads back'),
  def: z
    .string()
    .nullable()
    .describe(
      "The shared def the change is in, by its new name; null for the operation's own schema",
    ),
  pointer: z
    .string()
    .describe(
      'A JSON pointer into that def or schema; a property name over 120 characters is cut and ends in …',
    ),
  kind: z.enum(INTEGRATION_CHANGE_KINDS),
  breaking: z
    .boolean()
    .describe('True when a step that worked against the older version can fail or misread now'),
  message: z.string(),
});

export const IntegrationOperationChange = IntegrationOperationSummary.extend({
  breaking: z.boolean(),
  changes: z.array(IntegrationSchemaChange),
  /** True when more changes were found than `changes` lists. */
  truncated: z.boolean(),
});

/** How many workflow steps one diff lists (REQ-495); `workflows_truncated` marks more. */
export const INTEGRATION_DIFF_STEPS_LISTED = 1000;

/**
 * A published workflow with `call_operation` steps pinned to the diff's older version on an
 * operation the newer one removes or changes (REQ-495): what would change if it moved over.
 */
export const IntegrationDiffWorkflow = z.strictObject({
  id: z.string(),
  name: z.string(),
  version: z.number().int().min(1).describe('The workflow version that is serving'),
  breaking: z
    .boolean()
    .describe('True when any of its pinned steps, listed or not, uses a breaking operation'),
  steps: z.array(
    z.strictObject({
      node_id: z.string(),
      operation: z.string().describe('The operation id the step pins'),
      breaking: z
        .boolean()
        .describe('True when the operation is removed or changed in a breaking way'),
    }),
  ),
});

export const IntegrationDiff = z.strictObject({
  integration: IntegrationName,
  from_version: z.number().int().min(1),
  to_version: z.number().int().min(1),
  /** True when an operation was removed or changed in a breaking way. */
  breaking: z.boolean(),
  added: z.array(IntegrationOperationSummary),
  removed: z.array(IntegrationOperationSummary),
  changed: z.array(IntegrationOperationChange),
  workflows: z
    .array(IntegrationDiffWorkflow)
    .describe(
      'Published workflows whose steps pin from_version on a removed or changed operation, by id',
    ),
  workflows_truncated: z.boolean().describe('True when more steps use them than the 1,000 listed'),
});
export type IntegrationDiffWorkflow = z.infer<typeof IntegrationDiffWorkflow>;
export type IntegrationDiff = z.infer<typeof IntegrationDiff>;
