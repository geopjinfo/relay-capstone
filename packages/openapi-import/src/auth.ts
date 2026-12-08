import { cut } from './document.js';

/** The connection types (REQ-460) an imported scheme can be carried by. */
export type AuthConnectionType =
  'bearer' | 'basic' | 'api_key' | 'oauth2_client_credentials' | 'oauth2_authorization_code';

/**
 * A `components.securitySchemes` entry as a connection could carry it (REQ-494). Everything here
 * came from the spec, so it is shown as data and never sent anywhere by the importer. Each value
 * kept is one the connection contract would accept, so a suggestion never fails on save.
 */
export type AuthScheme =
  | { readonly kind: 'bearer'; readonly connection_types: readonly ['bearer'] }
  | { readonly kind: 'basic'; readonly connection_types: readonly ['basic'] }
  | {
      readonly kind: 'api_key';
      readonly connection_types: readonly ['api_key'];
      /** Lowercased, so it matches how a connection's header is compared. */
      readonly header: string;
    }
  | {
      readonly kind: 'oauth2';
      readonly connection_types: readonly AuthConnectionType[];
      readonly client_credentials?: { readonly token_url?: string };
      readonly authorization_code?: {
        readonly token_url?: string;
        readonly authorization_url?: string;
      };
      readonly scopes: readonly string[];
    }
  | {
      readonly kind: 'unsupported';
      readonly connection_types: readonly [];
      readonly reason: string;
    };

export const AUTH_LIMITS = Object.freeze({
  maxSchemes: 50,
  maxSchemeName: 100,
  maxScopes: 100,
  maxScopeLength: 200,
  /** All suggested scopes joined by spaces, as a connection's `scope` holds them. */
  maxScopesLength: 1000,
  maxAlternatives: 20,
  /** Scheme names one alternative may need together. */
  maxSchemesPerAlternative: 5,
  /** Entries of a `security` or `tags` list read before the rest is ignored. */
  maxEntriesRead: 100,
  maxTags: 20,
  maxTagLength: 60,
  maxUrlLength: 2048,
});

// Same rule and reserved names as the connection contract's header (REQ-460, REQ-465).
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'idempotency-key',
  'transfer-encoding',
]);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// eslint-disable-next-line no-control-regex -- control characters are what it looks for
const CONTROL = /[\x00-\x1f\x7f]/;
// RFC 6749 scope-token: printable ASCII except space, `"` and `\`.
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Postgres stores neither a NUL nor a lone surrogate, so such a string is left out (D-1293). */
function storable(value: string): boolean {
  return !value.includes('\0') && !LONE_SURROGATE.test(value);
}

function unsupported(reason: string): AuthScheme {
  return { kind: 'unsupported', connection_types: [], reason };
}

/** https with no user info, query or fragment, at most 2,048 characters once normalised. */
function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > AUTH_LIMITS.maxUrlLength) return undefined;
  // The URL parser rewrites these into a URL the spec never named (a lone surrogate to U+FFFD,
  // NUL percent-encoded, tab and newlines dropped), so such a URL is left out instead.
  if (CONTROL.test(value) || LONE_SURROGATE.test(value)) return undefined;
  const url = URL.parse(value.trim());
  if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
  if (url.search !== '' || url.hash !== '' || url.href.length > AUTH_LIMITS.maxUrlLength)
    return undefined;
  return url.href;
}

/** Space-separated length of the scopes kept so far. */
function joinedLength(scopes: ReadonlySet<string>): number {
  let n = Math.max(0, scopes.size - 1);
  for (const s of scopes) n += s.length;
  return n;
}

function scopesOf(flow: Readonly<Record<string, unknown>>, into: Set<string>): void {
  if (!isObject(flow['scopes'])) return;
  let length = joinedLength(into);
  for (const scope of Object.keys(flow['scopes'])) {
    if (into.size >= AUTH_LIMITS.maxScopes) return;
    // A cut scope would name a different scope, so one that doesn't fit is left out whole.
    if (scope.length > AUTH_LIMITS.maxScopeLength || !SCOPE_TOKEN.test(scope)) continue;
    if (into.has(scope)) continue;
    // A connection's `scope` is one string of at most 1,000 characters, so every suggestion
    // together must fit it.
    const grown = length + (into.size === 0 ? 0 : 1) + scope.length;
    if (grown > AUTH_LIMITS.maxScopesLength) continue;
    into.add(scope);
    length = grown;
  }
}

function oauth2(flows: unknown): AuthScheme {
  if (!isObject(flows)) return unsupported('OAuth2 with no flows');
  const types: AuthConnectionType[] = [];
  const scopes = new Set<string>();
  const client = flows['clientCredentials'];
  const code = flows['authorizationCode'];
  let clientCredentials: { token_url?: string } | undefined;
  let authorizationCode: { token_url?: string; authorization_url?: string } | undefined;
  if (isObject(client)) {
    types.push('oauth2_client_credentials');
    const tokenUrl = httpsUrl(client['tokenUrl']);
    clientCredentials = tokenUrl === undefined ? {} : { token_url: tokenUrl };
    scopesOf(client, scopes);
  }
  if (isObject(code)) {
    types.push('oauth2_authorization_code');
    const tokenUrl = httpsUrl(code['tokenUrl']);
    const authorizationUrl = httpsUrl(code['authorizationUrl']);
    authorizationCode = {
      ...(tokenUrl === undefined ? {} : { token_url: tokenUrl }),
      ...(authorizationUrl === undefined ? {} : { authorization_url: authorizationUrl }),
    };
    scopesOf(code, scopes);
  }
  // Implicit and password flows have no connection type: Relay never holds a person's password
  // and a worker can't refresh an implicit token.
  if (types.length === 0)
    return unsupported('OAuth2 without a client-credentials or authorization-code flow');
  return {
    kind: 'oauth2',
    connection_types: types,
    ...(clientCredentials === undefined ? {} : { client_credentials: clientCredentials }),
    ...(authorizationCode === undefined ? {} : { authorization_code: authorizationCode }),
    scopes: [...scopes],
  };
}

function apiKey(raw: Readonly<Record<string, unknown>>): AuthScheme {
  const where = raw['in'];
  if (where === 'query' || where === 'cookie') return unsupported(`an API key in the ${where}`);
  if (where !== 'header') return unsupported('an API key with no valid location');
  const header = raw['name'];
  if (typeof header !== 'string' || !HEADER_NAME.test(header))
    return unsupported('an API key header name that is not a valid header');
  const lower = header.toLowerCase();
  if (RESERVED_HEADERS.has(lower)) return unsupported('an API key in a header Relay sets itself');
  return { kind: 'api_key', connection_types: ['api_key'], header: lower };
}

function scheme(raw: unknown): AuthScheme | undefined {
  if (!isObject(raw)) return undefined;
  switch (raw['type']) {
    case 'http': {
      const name = typeof raw['scheme'] === 'string' ? raw['scheme'].toLowerCase() : '';
      if (name === 'bearer') return { kind: 'bearer', connection_types: ['bearer'] };
      if (name === 'basic') return { kind: 'basic', connection_types: ['basic'] };
      return unsupported(
        name === 'digest' ? 'HTTP digest' : 'an HTTP scheme other than bearer or basic',
      );
    }
    case 'apiKey':
      return apiKey(raw);
    case 'oauth2':
      return oauth2(raw['flows']);
    case 'openIdConnect':
      return unsupported('OpenID Connect discovery');
    case 'mutualTLS':
      return unsupported('mutual TLS');
    default:
      return undefined;
  }
}

/** `components.securitySchemes`, mapped; at most 50, in spec order. */
export function authSchemes(
  components: Readonly<Record<string, unknown>>,
): Record<string, AuthScheme> {
  const raw = components['securitySchemes'];
  const out: Record<string, AuthScheme> = {};
  if (!isObject(raw)) return out;
  let count = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (count >= AUTH_LIMITS.maxSchemes) break;
    if (name.length === 0 || name.length > AUTH_LIMITS.maxSchemeName || !storable(name)) continue;
    const mapped = scheme(value);
    if (mapped === undefined) continue;
    // defineProperty keeps a `__proto__` scheme name a plain key.
    Object.defineProperty(out, name, {
      value: mapped,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count += 1;
  }
  return out;
}

/**
 * A `security` list as alternatives, each the scheme names needed together (at most 5). `[]`
 * needs no auth and an empty alternative makes auth optional. An alternative naming a scheme
 * that wasn't kept, or one that is unsupported, can't be met and is left out, as is a repeat of
 * one already kept. When that leaves none of a non-empty list, the answer is null: auth is needed
 * and no connection can carry it. Call it once per list, since operations without their own share
 * the spec's answer.
 */
export function securityAlternatives(
  value: unknown,
  schemes: Readonly<Record<string, AuthScheme>>,
): string[][] | null {
  if (!Array.isArray(value) || value.length === 0) return [];
  const out: string[][] = [];
  const seen = new Set<string>();
  const end = Math.min(value.length, AUTH_LIMITS.maxEntriesRead);
  for (let i = 0; i < end && out.length < AUTH_LIMITS.maxAlternatives; i += 1) {
    const requirement: unknown = value[i];
    if (!isObject(requirement)) continue;
    const names = Object.keys(requirement);
    if (names.length > AUTH_LIMITS.maxSchemesPerAlternative) continue;
    // An unsupported scheme has no connection to carry it, so it can't meet an alternative.
    if (!names.every((n) => Object.hasOwn(schemes, n) && schemes[n]?.kind !== 'unsupported'))
      continue;
    // The same set of schemes in another order is the same alternative.
    const key = JSON.stringify([...names].sort());
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(names);
  }
  return out.length === 0 ? null : out;
}

/** String tags in order, whitespace folded, exact duplicates dropped, at most 20 of 60 chars. */
export function operationTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const end = Math.min(value.length, AUTH_LIMITS.maxEntriesRead);
  for (let i = 0; i < end && out.length < AUTH_LIMITS.maxTags; i += 1) {
    const tag: unknown = value[i];
    if (typeof tag !== 'string' || !storable(tag)) continue;
    const folded = cut(tag.trim().replace(/\s+/g, ' '), AUTH_LIMITS.maxTagLength);
    if (folded !== '' && !out.includes(folded)) out.push(folded);
  }
  return out;
}
