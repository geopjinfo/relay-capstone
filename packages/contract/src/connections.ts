import { z } from 'zod';
import { Timestamp } from './common.js';
import { IDEMPOTENCY_SUPPORT } from './idempotency.js';
import { SECRET_NAME_PATTERN } from './secrets.js';

// Connections (REQ-460): credentials a step uses by name, bound to the origins an admin allowed.
// Production profile only, behind RELAY_CONNECTIONS.

/** Same shape as a secret name, so `{"$connection": "NAME"}` reads like `{"$secret": "NAME"}`. */
export const ConnectionName = z
  .string()
  .regex(SECRET_NAME_PATTERN, 'must be a letter, then letters, digits or _ (at most 64)');

export const CONNECTION_TYPES = [
  'bearer',
  'api_key',
  'basic',
  'hmac',
  'oauth2_client_credentials',
  'oauth2_authorization_code',
  'mcp',
] as const;
export const ConnectionType = z.enum(CONNECTION_TYPES);
export type ConnectionType = z.infer<typeof ConnectionType>;

/** What the target does with a repeated Idempotency-Key, as an admin declares it (REQ-480). */
export const ConnectionIdempotency = z
  .enum(IDEMPOTENCY_SUPPORT)
  .describe(
    'Whether the target dedupes a repeated Idempotency-Key: honoured, not_honoured or unknown',
  );

export const CONNECTION_STATUSES = ['unchecked', 'ok', 'failing', 'disabled'] as const;
export const ConnectionStatus = z.enum(CONNECTION_STATUSES);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

/** The most origins one version allows, and the longest credential value. */
export const CONNECTION_ORIGINS_MAX = 20;
export const CONNECTION_SECRET_MAX = 8_192;

const HeaderName = z
  .string()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/, 'must be an HTTP header name')
  // A connection must never set what the transport or the idempotency contract owns. The client
  // sets Content-Type for a JSON body, so a credential there would be overwritten (REQ-465).
  .refine(
    (h) =>
      !['host', 'content-length', 'content-type', 'idempotency-key', 'transfer-encoding'].includes(
        h.toLowerCase(),
      ),
    'is reserved',
  );
const Credential = z.string().min(1).max(CONNECTION_SECRET_MAX);
// Sent as a header value: a control character (a pasted trailing newline, say) or a character
// past 0xFF would fail every call at send time, and HTTP clients trim outer spaces and tabs, so
// the credential sent would differ from the one stored. All are refused when the admin can still
// see why.
const HeaderCredential = Credential.refine((v) => {
  for (let i = 0; i < v.length; i += 1) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c > 0xff) return false;
  }
  return v.trim() === v;
}, 'must be printable Latin-1 with no control characters, such as a newline, and no leading or trailing space');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where an OAuth2 client sends its secret (REQ-466): https, or http to a loopback host for a local
 * provider. No user info, query or fragment, so the URL shown on read is the URL called.
 */
export const TokenUrl = z
  .string()
  .max(2048)
  .refine((v) => {
    const u = URL.parse(v);
    if (u === null || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '')
      return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname));
  }, 'must be an https URL (http only to a loopback host) with no user info, query or fragment');

// Sent form-encoded in a body or a Basic header: printable ASCII (RFC 6749 VSCHAR), spaces only
// inside, since an outer one would be lost or added by someone copying it.
const ClientId = z
  .string()
  .min(1)
  .max(256)
  .regex(
    /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/,
    'must be printable ASCII with no leading or trailing space',
  );

/** What both OAuth2 types send to the token endpoint (REQ-466). */
const oauthClientFields = {
  token_url: TokenUrl,
  client_id: ClientId,
  scope: z
    .string()
    .min(1)
    .max(1000)
    .regex(
      /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/,
      'must be scope tokens separated by single spaces',
    )
    .optional(),
  audience: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[\x20-\x7e]+$/, 'must be printable ASCII')
    .optional(),
  client_auth: z.enum(['basic', 'body']).default('basic'),
};

/** The most tools one MCP connection allows. */
export const MCP_TOOLS_MAX = 50;
// MCP's tool name rule (2025-11-25 spec): 1 to 128 of letters, digits, _, - and .
const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** A comma-separated list of MCP tool names: none twice, at most MCP_TOOLS_MAX. */
const McpToolList = z
  .string()
  .max(MCP_TOOLS_MAX * 130)
  .refine(
    (v) => {
      const names = mcpToolNames(v);
      return (
        names.length >= 1 &&
        names.length <= MCP_TOOLS_MAX &&
        names.every((n) => MCP_TOOL_NAME.test(n)) &&
        new Set(names).size === names.length
      );
    },
    `must be 1 to ${String(MCP_TOOLS_MAX)} distinct tool names (letters, digits, _ - .), comma-separated`,
  );

/** The names in an MCP connection's `tools` or `read_only_tools`; the stored form is a string. */
export function mcpToolNames(list: string | undefined): string[] {
  return (list ?? '')
    .split(',')
    .map((n) => n.trim())
    .filter((n) => n !== '');
}

// An MCP server's Streamable HTTP endpoint: https, or http on loopback for a local server. No
// query, since config is shown on read and a key pasted into the URL would be shown with it.
const McpUrl = z
  .string()
  .max(2048)
  .refine((v) => {
    const u = URL.parse(v);
    return (
      u !== null &&
      u.username === '' &&
      u.password === '' &&
      u.hash === '' &&
      u.search === '' &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)))
    );
  }, 'must be an https URL (http only on localhost), with no credentials, query or fragment');

/**
 * Each type's plain settings (`config`, shown on read) and credentials (`secrets`, write-only).
 * The worker turns bearer, api_key and basic credentials into a request header when a step names
 * the connection (REQ-460 part two); hmac signs the body it sends, in its header (REQ-465);
 * oauth2_client_credentials trades its client secret for an access token (REQ-466).
 */
export const CONNECTION_SHAPES = {
  bearer: { config: z.strictObject({}), secrets: z.strictObject({ token: HeaderCredential }) },
  api_key: {
    config: z.strictObject({ header: HeaderName }),
    secrets: z.strictObject({ key: HeaderCredential }),
  },
  basic: {
    config: z.strictObject({
      // RFC 7617: the user id can't hold a colon.
      username: z
        .string()
        .min(1)
        .max(256)
        .regex(/^[^:]*$/, 'must not contain a colon'),
    }),
    secrets: z.strictObject({ password: Credential }),
  },
  hmac: {
    config: z.strictObject({
      header: HeaderName,
      algorithm: z.enum(['sha256', 'sha512']),
      encoding: z.enum(['hex', 'base64']),
    }),
    secrets: z.strictObject({ secret: Credential }),
  },
  // REQ-466: the worker gets an access token from token_url and sends it as a bearer token.
  oauth2_client_credentials: {
    config: z.strictObject(oauthClientFields),
    secrets: z.strictObject({ client_secret: Credential }),
  },
  // REQ-466 part two: a person consents at authorize_url; the worker refreshes the grant.
  oauth2_authorization_code: {
    config: z.strictObject({ ...oauthClientFields, authorize_url: TokenUrl }),
    secrets: z.strictObject({ client_secret: Credential }),
  },
  // REQ-470: an MCP server's endpoint and the tools a workflow may call there. Only the admin's
  // read_only_tools skip a per-call approval; a tool's own annotations are never trusted for it.
  mcp: {
    config: z
      .strictObject({
        url: McpUrl,
        tools: McpToolList,
        read_only_tools: McpToolList.optional(),
      })
      .refine(
        (c) => mcpToolNames(c.read_only_tools).every((n) => mcpToolNames(c.tools).includes(n)),
        { error: 'read_only_tools must all be in tools', path: ['read_only_tools'] },
      ),
    secrets: z.strictObject({ token: HeaderCredential.optional() }),
  },
} as const satisfies Record<
  ConnectionType,
  { readonly config: z.ZodType; readonly secrets: z.ZodType }
>;

/**
 * `scheme://host:port`, lowercase, with the scheme's port filled in: the form the worker compares
 * a resolved request URL against. Null when `raw` is not a bare http(s) origin.
 */
export function normalizeOrigin(raw: string): string | null {
  const u = URL.parse(raw);
  if (u === null || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  // An origin only: anything after the authority would read as a narrower grant than it is.
  if (u.username !== '' || u.password !== '' || u.pathname !== '/' || u.hostname === '')
    return null;
  // One exact host: no wildcard that a later reader might treat as a pattern, no trailing-dot
  // spelling of a name already listed, and a port something can listen on.
  if (u.hostname.includes('*') || u.hostname.endsWith('.') || u.port === '0') return null;
  // An empty `?` or `#` parses to nothing, so check what followed the authority as written.
  const rest = raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  if (rest !== '' && rest !== '/') return null;
  const port = u.port === '' ? (u.protocol === 'https:' ? '443' : '80') : u.port;
  return `${u.protocol}//${u.hostname}:${port}`;
}

export const ConnectionOrigin = z
  .string()
  .max(300)
  .transform((v, ctx) => {
    const origin = normalizeOrigin(v);
    if (origin === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'must be an http or https origin with no path, query, fragment or user info',
      });
      return z.NEVER;
    }
    return origin;
  });

const AllowedOrigins = z
  .array(ConnectionOrigin)
  .min(1)
  .max(CONNECTION_ORIGINS_MAX)
  .refine((o) => new Set(o).size === o.length, 'lists the same origin twice')
  .describe('Where this credential may be sent: scheme, host and port, set by an admin');

const putVariant = <T extends ConnectionType>(type: T) =>
  z.strictObject({
    type: z.literal(type),
    config: CONNECTION_SHAPES[type].config,
    secrets: CONNECTION_SHAPES[type].secrets
      .optional()
      .describe('Write-only. Omit to keep the current version’s credentials (same type only)'),
    allowed_origins: AllowedOrigins,
    idempotency: ConnectionIdempotency.optional().describe(
      "Whether the target dedupes a repeated Idempotency-Key. Omit to keep the current version's; a first version is unknown",
    ),
  });

/** `PUT /connections/{name}`: the next version; the first one must carry `secrets`. */
export const PutConnectionRequest = z.discriminatedUnion('type', [
  putVariant('bearer'),
  putVariant('api_key'),
  putVariant('basic'),
  putVariant('hmac'),
  putVariant('oauth2_client_credentials'),
  putVariant('oauth2_authorization_code'),
  putVariant('mcp'),
]);
export type PutConnectionRequest = z.infer<typeof PutConnectionRequest>;

export const ConnectionParams = z.strictObject({ name: ConnectionName });
export type ConnectionParams = z.infer<typeof ConnectionParams>;

/** One version as the api shows it: settings and origins, never a credential. */
export const ConnectionVersion = z.strictObject({
  version: z.int().min(1),
  type: ConnectionType,
  config: z.record(z.string(), z.string()),
  allowed_origins: z.array(z.string()),
  idempotency: ConnectionIdempotency,
  secrets_from_version: z
    .int()
    .min(1)
    .describe('The version whose credentials this one uses; its own number when it set them'),
  created_at: Timestamp,
});
export type ConnectionVersion = z.infer<typeof ConnectionVersion>;

export const ConnectionSummary = z.strictObject({
  name: z.string(),
  type: ConnectionType,
  status: ConnectionStatus,
  current_version: z.int().min(1),
  allowed_origins: z.array(z.string()),
  idempotency: ConnectionIdempotency.describe("The current version's declaration"),
  last_checked_at: Timestamp.nullable(),
  last_error: z.string().nullable(),
  updated_at: Timestamp,
});
export type ConnectionSummary = z.infer<typeof ConnectionSummary>;

/**
 * A consent-based connection's grant (REQ-466 part two): whether a person has consented, never a
 * token. `revoked` says why: a disconnect, the provider refusing the refresh token, or an access
 * token that ran out with no refresh token.
 */
export const ConnectionConsent = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('none') }),
  z.strictObject({ status: z.literal('granted'), granted_at: Timestamp }),
  z.strictObject({
    status: z.literal('revoked'),
    revoked_at: Timestamp,
    reason: z.enum(['disconnected', 'invalid_grant', 'expired']),
  }),
]);
export type ConnectionConsent = z.infer<typeof ConnectionConsent>;

/** `GET /connections/{name}`: the summary and every version, newest first. */
export const Connection = ConnectionSummary.extend({
  versions: z.array(ConnectionVersion),
  consent: ConnectionConsent.optional().describe('Only on oauth2_authorization_code connections'),
});
export type Connection = z.infer<typeof Connection>;

export const ConnectionList = z.strictObject({ connections: z.array(ConnectionSummary) });
export type ConnectionList = z.infer<typeof ConnectionList>;

/**
 * `POST /connections/{name}/check`: one live GET to `url` with the current version's credential
 * (REQ-460 part three). The url's origin must be one the version allows.
 */
export const CheckConnectionRequest = z.strictObject({
  url: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    // Allowed origins refuse user info, so a check url does too.
    .refine((u) => {
      const parsed = URL.parse(u);
      return parsed !== null && parsed.username === '' && parsed.password === '';
    }, 'must not contain user info')
    .describe('An http(s) URL on one of the current version’s allowed origins, fetched with GET'),
});
export type CheckConnectionRequest = z.infer<typeof CheckConnectionRequest>;

/** What a check found. The response body is never kept or shown; only its status is. */
export const ConnectionCheck = z.strictObject({
  name: z.string(),
  version: z.int().min(1),
  status: z.enum(['ok', 'failing']),
  http_status: z.int().nullable().describe('The response status, or null when none came back'),
  error: z
    .string()
    .nullable()
    .describe('Why the check failed: the status, a timeout, a network error or a refusal'),
  checked_at: Timestamp,
  recorded: z
    .boolean()
    .describe('False when the connection changed or was disabled while the check ran'),
});
export type ConnectionCheck = z.infer<typeof ConnectionCheck>;

/** `GET /connections/{name}/usage`: published workflows whose serving version names it. */
export const ConnectionUsage = z.strictObject({
  name: z.string(),
  workflows: z.array(
    z.strictObject({ id: z.string(), name: z.string(), version: z.int().min(1).nullable() }),
  ),
  truncated: z.boolean().describe('True when more than the 200 shown use it'),
});
export type ConnectionUsage = z.infer<typeof ConnectionUsage>;

/**
 * `GET /catalog/connections` (REQ-480, REQ-494): each connection's name, type and declared
 * idempotency support, and nothing else, so the builder can badge steps and offer connections
 * for anyone who can read workflows.
 */
export const CatalogConnections = z.strictObject({
  connections: z.array(
    z.strictObject({
      name: z.string(),
      idempotency: ConnectionIdempotency,
      /** So the builder offers only connections that can carry an imported operation's scheme (REQ-494). */
      type: ConnectionType,
    }),
  ),
});
export type CatalogConnections = z.infer<typeof CatalogConnections>;

/** `POST /connections/{name}/consent`: where to send the person's browser next. */
export const ConnectionConsentStart = z.strictObject({
  authorize_url: z.string().describe("The provider's consent page, with state and PKCE challenge"),
});
export type ConnectionConsentStart = z.infer<typeof ConnectionConsentStart>;

/** The provider's redirect back: a code and the state, or its error. */
export const ConnectionConsentCallbackQuery = z.object({
  code: z.string().max(4096).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
});
export type ConnectionConsentCallbackQuery = z.infer<typeof ConnectionConsentCallbackQuery>;
