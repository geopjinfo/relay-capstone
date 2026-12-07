import { cut } from './document.js';

/** The connection types (REQ-460) an imported scheme can be carried by. */
export type AuthConnectionType =
  'bearer' | 'basic' | 'api_key' | 'oauth2_client_credentials' | 'oauth2_authorization_code';

/**
 * A `components.securitySchemes` entry as a connection could carry it (REQ-494). Everything here
 * came from the spec, so it is shown as data and never sent anywhere by the importer.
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
      /** Only an https URL; anything else is dropped rather than suggested to an admin. */
      readonly token_url?: string;
      readonly authorization_url?: string;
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
  maxAlternatives: 20,
  maxTags: 20,
  maxTagLength: 60,
  maxUrlLength: 2048,
});

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unsupported(reason: string): AuthScheme {
  return { kind: 'unsupported', connection_types: [], reason };
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > AUTH_LIMITS.maxUrlLength) return undefined;
  const url = URL.parse(value.trim());
  if (url === null || url.protocol !== 'https:' || url.username !== '' || url.password !== '')
    return undefined;
  return url.href;
}

function oauth2(flows: unknown): AuthScheme {
  if (!isObject(flows)) return unsupported('OAuth2 with no flows');
  const types: AuthConnectionType[] = [];
  const scopes = new Set<string>();
  let tokenUrl: string | undefined;
  let authorizationUrl: string | undefined;
  for (const [flowName, type] of [
    ['clientCredentials', 'oauth2_client_credentials'],
    ['authorizationCode', 'oauth2_authorization_code'],
  ] as const) {
    const flow = flows[flowName];
    if (!isObject(flow)) continue;
    types.push(type);
    tokenUrl ??= httpsUrl(flow['tokenUrl']);
    if (type === 'oauth2_authorization_code')
      authorizationUrl ??= httpsUrl(flow['authorizationUrl']);
    if (isObject(flow['scopes'])) {
      for (const scope of Object.keys(flow['scopes'])) {
        if (scopes.size >= AUTH_LIMITS.maxScopes) break;
        // A cut scope would name a different scope, so an overlong one is left out whole.
        if (scope.length <= AUTH_LIMITS.maxScopeLength) scopes.add(scope);
      }
    }
  }
  // Implicit and password flows have no connection type: Relay never holds a user's password
  // and an implicit token can't be refreshed by a worker.
  if (types.length === 0)
    return unsupported('OAuth2 without a client-credentials or authorization-code flow');
  return {
    kind: 'oauth2',
    connection_types: types,
    ...(tokenUrl === undefined ? {} : { token_url: tokenUrl }),
    ...(authorizationUrl === undefined ? {} : { authorization_url: authorizationUrl }),
    scopes: [...scopes],
  };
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
    case 'apiKey': {
      if (raw['in'] !== 'header')
        return unsupported(`an API key in the ${raw['in'] === 'cookie' ? 'cookie' : 'query'}`);
      const header = raw['name'];
      if (typeof header !== 'string' || !HEADER_NAME.test(header))
        return unsupported('an API key header name that is not a valid header');
      return { kind: 'api_key', connection_types: ['api_key'], header: header.toLowerCase() };
    }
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
    if (name.length === 0 || name.length > AUTH_LIMITS.maxSchemeName) continue;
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
 * The operation's security alternatives, each the scheme names it needs together; the operation's
 * own `security` replaces the spec's. `[]` needs nothing, and an empty alternative means auth is
 * optional. An alternative naming a scheme that wasn't kept can't be met, so it is left out.
 */
export function operationSecurity(
  own: unknown,
  fallback: unknown,
  schemes: Readonly<Record<string, AuthScheme>>,
): string[][] {
  const list = Array.isArray(own) ? own : Array.isArray(fallback) ? fallback : [];
  const out: string[][] = [];
  for (const requirement of list) {
    if (out.length >= AUTH_LIMITS.maxAlternatives) break;
    if (!isObject(requirement)) continue;
    const names = Object.keys(requirement);
    if (names.every((n) => Object.hasOwn(schemes, n))) out.push(names);
  }
  return out;
}

/** String tags in order, whitespace folded, exact duplicates dropped, at most 20 of 60 chars. */
export function operationTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const tag of value) {
    if (out.length >= AUTH_LIMITS.maxTags) break;
    if (typeof tag !== 'string') continue;
    const folded = cut(tag.trim().replace(/\s+/g, ' '), AUTH_LIMITS.maxTagLength);
    if (folded !== '' && !out.includes(folded)) out.push(folded);
  }
  return out;
}
