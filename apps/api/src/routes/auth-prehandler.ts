import type { FastifyReply, FastifyRequest } from 'fastify';
import { API_KEY_SCOPES, CSRF_HEADER, type ApiKeyScope } from '@relay/contract';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { looksLikeApiKey, parseApiKey, type ApiKeyVerifier } from '../lib/api-key.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { secretEquals } from '../lib/secret-compare.js';
import {
  hashSessionToken,
  sessionCookieSent,
  sessionTokenFrom,
  type SessionVerifier,
} from '../lib/session-token.js';
import { ANY_KEY, NO_KEY, scopeFor } from './route-scopes.js';

const BEARER = /^Bearer[ ]+(\S+)[ ]*$/i;

/** Who made a platform request. REQ-213 turns this into roles; until then it is recorded only. */
export type Actor =
  | { readonly kind: 'demo_token' }
  | {
      readonly kind: 'api_key';
      readonly keyId: string;
      readonly workspaceId: string;
      readonly scopes: readonly ApiKeyScope[];
    }
  | { readonly kind: 'session'; readonly sessionId: string; readonly userId: string };

export interface PlatformAuthOptions {
  /** `RELAY_DEMO_TOKEN`, or null when `RELAY_DEMO_TOKEN_DISABLED` is on. */
  readonly demoToken: string | null;
  /** Present only when `RELAY_API_KEYS` is on, which the graded profile refuses. */
  readonly keys: ApiKeyVerifier | null;
  /** Present only when a sign-in flag is on, which the graded profile refuses (REQ-211). */
  readonly sessions?: SessionVerifier | null;
  /** Production only; under graded nothing is recorded, so the v1 hook is unchanged (REQ-216). */
  readonly events?: SecurityEventSink | null;
}

const actors = new WeakMap<FastifyRequest, Actor>();

/** The request's actor; set for every request that passed the platform hook. */
export function actorOf(req: FastifyRequest): Actor | undefined {
  return actors.get(req);
}

async function unauthorized(reply: FastifyReply): Promise<void> {
  // Byte for byte the v1 answer (REQ-025), whatever was wrong with the credential.
  await reply
    .code(ERROR_STATUS.unauthorized)
    .header('www-authenticate', 'Bearer')
    .send(errorBody({ code: 'unauthorized', message: 'Missing or invalid bearer token' }));
}

async function forbidden(reply: FastifyReply, message: string): Promise<void> {
  await reply.code(ERROR_STATUS.forbidden).send(errorBody({ code: 'forbidden', message }));
}

// The table's CHECK keeps stored scopes inside the contract set; this narrows the type.
// Methods a browser may send cross-site without a preflight that change nothing (RFC 9110 9.2.1).
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * A cookie-authenticated unsafe request must carry `x-relay-csrf: 1` (REQ-217). SameSite=Lax
 * already keeps the cookie off cross-site POSTs; the header also covers a same-site attacker
 * (a sibling subdomain), which SameSite doesn't, since only script on the page can add it and
 * the api answers no CORS preflight.
 */
export function csrfHeaderOk(req: FastifyRequest): boolean {
  return SAFE_METHODS.has(req.method) || req.headers[CSRF_HEADER] === '1';
}

const isKnownScope = (s: string): s is ApiKeyScope => API_KEY_SCOPES.some((k) => k === s);

/**
 * The platform credential check (REQ-025, REQ-212). The demo token is compared first, in
 * constant time, before any key parsing, so the graded path is exactly v1: under graded `keys`
 * is always null and this is the v1 hook. A key is parsed (checksum first, so junk costs no
 * query), looked up by hash, then checked against the route's scope.
 */
export function createPlatformAuth(
  opts: PlatformAuthOptions,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const { demoToken, keys } = opts;
  const sessions = opts.sessions ?? null;
  const events = opts.events ?? null;
  return async (req, reply) => {
    const header = req.headers.authorization;
    // A bearer credential wins over a cookie; without one, the session cookie is tried.
    if (header === undefined && sessions !== null) {
      return sessionAuth(sessions, events, req, reply);
    }
    // No credential at all is a plain 401, not an event: every unauthenticated probe sends that.
    if (header === undefined) return unauthorized(reply);
    const given = BEARER.exec(header)?.[1];
    if (given === undefined) {
      events?.record(req, 'bearer_rejected', { reason: 'malformed_header' });
      return unauthorized(reply);
    }
    if (demoToken !== null && secretEquals(given, demoToken)) {
      actors.set(req, { kind: 'demo_token' });
      return;
    }
    if (keys === null || !looksLikeApiKey(given)) {
      events?.record(req, 'bearer_rejected', { reason: 'unknown_bearer' });
      return unauthorized(reply);
    }
    const hash = parseApiKey(given, keys.env);
    if (hash === null) {
      events?.record(req, 'api_key_rejected', { reason: 'malformed_key' });
      return unauthorized(reply);
    }
    const key = await keys.find(hash);
    if (key === null) {
      events?.record(req, 'api_key_rejected', { reason: 'unknown_revoked_or_expired' });
      return unauthorized(reply);
    }

    // From here the caller is a real key holder, so the answer may say what is missing.
    const scopes = key.scopes.filter(isKnownScope);
    // Every later line for this request names the key, never the secret. Fastify writes the
    // access log through reply.log, which exists before this hook runs, so both are rebound.
    req.log = req.log.child({ api_key_id: key.id });
    reply.log = reply.log.child({ api_key_id: key.id });
    // Stamped before the scope check: the key was presented, even if this route refuses it.
    keys.touch(key.id);
    const denied = (reason: string): void => {
      // req.log already carries api_key_id.
      events?.record(req, 'api_key_forbidden', { reason });
    };
    if (key.workspaceId !== keys.servedWorkspaceId) {
      denied('other_workspace');
      return forbidden(reply, "This API key's workspace is not served by this api yet");
    }
    const needed = scopeFor(req.method, req.routeOptions.url);
    if (needed === null || needed === NO_KEY) {
      denied('route_refuses_keys');
      return forbidden(reply, 'API keys can not call this route');
    }
    if (needed !== ANY_KEY && !scopes.includes(needed)) {
      denied('missing_scope');
      return forbidden(reply, `This API key lacks the ${needed} scope`);
    }
    actors.set(req, { kind: 'api_key', keyId: key.id, workspaceId: key.workspaceId, scopes });
  };
}

/** The console's session cookie (REQ-211). Any active session may call every platform route
 * until roles land (REQ-213): a session belongs to a person the operator created. */
async function sessionAuth(
  sessions: SessionVerifier,
  events: SecurityEventSink | null,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const token = sessionTokenFrom(req.headers.cookie);
  if (token === null) {
    if (sessionCookieSent(req.headers.cookie)) {
      events?.record(req, 'session_rejected', { reason: 'malformed_cookie' });
    }
    return unauthorized(reply);
  }
  const found = await sessions.find(hashSessionToken(token));
  if (found === null) {
    // Mostly a session that ended on time; a burst of them is a guessed or stolen cookie.
    events?.record(req, 'session_rejected', { reason: 'no_active_session' });
    return unauthorized(reply);
  }
  req.log = req.log.child({ user_id: found.userId, session_id: found.sessionId });
  reply.log = reply.log.child({ user_id: found.userId, session_id: found.sessionId });
  if (!csrfHeaderOk(req)) {
    // req.log already carries user_id.
    events?.record(req, 'csrf_rejected', { reason: 'platform_route' });
    return forbidden(reply, `A signed-in change needs the ${CSRF_HEADER}: 1 header`);
  }
  // Caches treat Authorization as private by rule but not cookies, so say it outright.
  void reply.header('cache-control', 'private, no-store');
  sessions.touch(found.sessionId);
  actors.set(req, { kind: 'session', sessionId: found.sessionId, userId: found.userId });
}

/** The v1 hook, kept for callers that only have the demo token. */
export function createRequireToken(
  token: string,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return createPlatformAuth({ demoToken: token, keys: null });
}
