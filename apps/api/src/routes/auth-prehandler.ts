import type { FastifyReply, FastifyRequest } from 'fastify';
import { API_KEY_SCOPES, CSRF_HEADER, WORKSPACE_HEADER, type ApiKeyScope } from '@relay/contract';
import type { Cache } from '@relay/platform';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { looksLikeApiKey, parseApiKey, type ApiKeyVerifier } from '../lib/api-key.js';
import { secretEquals } from '../lib/secret-compare.js';
import {
  hashSessionToken,
  sessionCookieSent,
  sessionTokenFrom,
  ACCOUNT_TOTP_MESSAGE,
  TOTP_ENROLMENT_MESSAGE,
  type SessionVerifier,
} from '../lib/session-token.js';
import type { RateLimiter } from '../lib/rate-limiter.js';
import { sendRateLimited } from './rate-limit-hooks.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import {
  decide,
  denialMessage,
  capCouldDeny,
  grantCouldAllow,
  type AccessResolver,
  type Actor,
  type Resource,
} from '../lib/permissions.js';
import { permissionFor, type RoutePermission } from './route-scopes.js';
import { DEFAULT_TENANT, setRequestTenant, tenancyMode } from '../tenancy/request-tenant.js';

const BEARER = /^Bearer[ ]+(\S+)[ ]*$/i;

export type { Actor } from '../lib/permissions.js';

export interface PlatformAuthOptions {
  /** `RELAY_DEMO_TOKEN`, or null when `RELAY_DEMO_TOKEN_DISABLED` is on. */
  readonly demoToken: string | null;
  /** Present only when `RELAY_API_KEYS` is on, which the graded profile refuses. */
  readonly keys: ApiKeyVerifier | null;
  /** Present only when a sign-in flag is on, which the graded profile refuses (REQ-211). */
  readonly sessions?: SessionVerifier | null;
  /** Roles and grants for sessions (REQ-213); required whenever `sessions` is present. */
  readonly access?: AccessResolver | null;
  /** Production only; under graded nothing is recorded, so the v1 hook is unchanged (REQ-216). */
  readonly events?: SecurityEventSink | null;
  /**
   * Counts each API key's requests, production only (REQ-260), and in multi mode each signed-in
   * user's (REQ-787); null is no limit.
   */
  readonly rateLimiter?: RateLimiter | null;
  /**
   * The org of the request's workspace, for the org bucket every session and key request of the
   * org shares in multi mode (REQ-756); null or absent counts no org.
   */
  readonly orgOf?: (() => Promise<string | null>) | null;
  /** Metadata for registered routes. Access checks still use the current actor. */
  readonly routePermissions?: Cache<RoutePermission>;
}

const actors = new WeakMap<FastifyRequest, Actor>();

/** The request's actor; set for every request that passed the platform hook. */
export function actorOf(req: FastifyRequest): Actor | undefined {
  return actors.get(req);
}

/** Asks again whether the request's credential still allows its route, as of now. */
export type PrincipalCheck = () => Promise<boolean>;
const rechecks = new WeakMap<FastifyRequest, PrincipalCheck>();

/**
 * For a long-lived request (SSE, REQ-235): the same credential and route check the hook ran,
 * against today's keys, sessions and roles, so a revoked key, an ended session or a lost role
 * ends the stream. Set for every request that passed the platform hook.
 */
export function recheckOf(req: FastifyRequest): PrincipalCheck | undefined {
  return rechecks.get(req);
}

async function unauthorized(reply: FastifyReply): Promise<void> {
  // Byte for byte the v1 answer (REQ-025), whatever was wrong with the credential.
  await reply
    .code(ERROR_STATUS.unauthorized)
    .header('www-authenticate', 'Bearer')
    .send(errorBody({ code: 'unauthorized', message: 'Missing or invalid bearer token' }));
}

// Another tenant's workspace is reported as missing, never as forbidden, so ids can't be probed
// (D-V3-8, ADR-0012).
async function notFound(reply: FastifyReply): Promise<void> {
  await reply
    .code(ERROR_STATUS.not_found)
    .send(errorBody({ code: 'not_found', message: 'Not found' }));
}

const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,64}$/;
const BILLING_OWNER_ONLY = 'Billing requires a signed-in org owner session';

/** Multi-mode billing is the org's (REQ-733, D-2664); no org role reader means no. */
async function isOrgOwner(access: AccessResolver, userId: string): Promise<boolean> {
  return access.orgRoleOf !== undefined && (await access.orgRoleOf(userId)) === 'owner';
}

/** The workspace a multi-mode session names, or null when the header is absent or malformed. */
function requestedWorkspace(req: FastifyRequest): string | null {
  const raw = req.headers[WORKSPACE_HEADER];
  return typeof raw === 'string' && WORKSPACE_ID.test(raw) ? raw : null;
}

async function forbidden(reply: FastifyReply, message: string): Promise<void> {
  await reply.code(ERROR_STATUS.forbidden).send(errorBody({ code: 'forbidden', message }));
}

/**
 * Its own code, so the console can send the person to their account page (REQ-726). Sign-in uses
 * the same word for an admin an operator must enrol; the console tells them apart by the route.
 */
async function totpEnrolmentRequired(reply: FastifyReply): Promise<void> {
  await reply
    .code(ERROR_STATUS.totp_enrolment_required)
    .send(errorBody({ code: 'totp_enrolment_required', message: ACCOUNT_TOTP_MESSAGE }));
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
 * The platform credential check (REQ-025, REQ-212, REQ-213). The demo token is compared
 * first, in constant time, before any key parsing, so the graded path is exactly v1: under
 * graded `keys` and `sessions` are always null and this is the v1 hook. A key is parsed
 * (checksum first, so junk costs no query), looked up by hash, then checked by `decide`
 * against the route's action, as a session is.
 */
export function createPlatformAuth(
  opts: PlatformAuthOptions,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const { demoToken, keys } = opts;
  const sessions = opts.sessions ?? null;
  const access = opts.access ?? null;
  const events = opts.events ?? null;
  const rateLimiter = opts.rateLimiter ?? null;
  const orgOf = opts.orgOf ?? null;
  // Multi mode only (REQ-756): single mode's one org is the install, and its pins stay still.
  const countOrg = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (rateLimiter === null || orgOf === null || tenancyMode() !== 'multi') return true;
    const orgId = await orgOf();
    if (orgId === null) return true;
    const rate = await rateLimiter.check('org', orgId);
    if (rate.allowed) return true;
    events?.record(req, 'rate_limited', { reason: 'org' });
    await sendRateLimited(reply, rate.retryAfterSeconds);
    return false;
  };
  if (sessions !== null && access === null) {
    throw new Error('sessions need an access resolver to check roles (REQ-213)');
  }
  return async (req, reply) => {
    const header = req.headers.authorization;
    // A bearer credential wins over a cookie; without one, the session cookie is tried.
    if (header === undefined && sessions !== null && access !== null) {
      return sessionAuth(
        {
          sessions,
          access,
          events,
          rateLimiter,
          countOrg,
          routePermissions: opts.routePermissions,
        },
        req,
        reply,
      );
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
      setRequestTenant(DEFAULT_TENANT);
      // Production names the credential on every later line, as a key's id is (REQ-276); the
      // events sink exists only there, so graded's log lines stay v1's.
      if (events !== null) {
        req.log = req.log.child({ auth: 'demo_token' });
        reply.log = reply.log.child({ auth: 'demo_token' });
      }
      // The token is config: it changes only with a restart, which ends the stream anyway.
      rechecks.set(req, () => Promise.resolve(true));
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
    // Multi mode: everything after this, the key's rate limit included, is the key's workspace.
    if (tenancyMode() === 'multi') setRequestTenant({ workspaceId: key.workspaceId });

    // From here the caller is a real key holder, so the answer may say what is missing.
    const scopes = key.scopes.filter(isKnownScope);
    // Every later line for this request names the key, never the secret. Fastify writes the
    // access log through reply.log, which exists before this hook runs, so both are rebound.
    req.log = req.log.child({ api_key_id: key.id });
    reply.log = reply.log.child({ api_key_id: key.id });
    // Stamped before the scope check: the key was presented, even if this route refuses it.
    keys.touch(key.id);
    // Every request a key makes counts, refused ones too: the limit is on the key's traffic.
    if (rateLimiter !== null) {
      const rate = await rateLimiter.check('api_key', key.id);
      if (!rate.allowed) {
        events?.record(req, 'rate_limited', { reason: 'api_key' });
        return sendRateLimited(reply, rate.retryAfterSeconds);
      }
    }
    // Then the org's shared bucket: only requests the key's own limit let through, so one runaway
    // key can't spend the allowance of the org's other keys and members.
    if (!(await countOrg(req, reply))) return;
    const actor: Actor = { kind: 'api_key', keyId: key.id, workspaceId: key.workspaceId, scopes };
    // req.log already carries api_key_id.
    const denied = (reason: string): void => {
      events?.record(req, 'api_key_forbidden', { reason });
    };
    // The workspace first, as before roles, so a foreign key always hears about its workspace.
    // A multi-mode api serves every workspace, and a key acts only in its own (REQ-710).
    const served = tenancyMode() === 'multi' ? key.workspaceId : keys.servedWorkspaceId;
    if (key.workspaceId !== served) {
      denied('other_workspace');
      return forbidden(reply, "This API key's workspace is not served by this api yet");
    }
    const route = permissionFor(req.method, req.routeOptions.url, opts.routePermissions);
    if (route === null) {
      denied('no_key_route');
      return forbidden(reply, 'API keys can not call this route');
    }
    const verdict = decide(actor, route.action, { workspaceId: served });
    if (!verdict.allowed) {
      denied(verdict.reason);
      return forbidden(reply, denialMessage(verdict, route.action));
    }
    actors.set(req, actor);
    setRequestTenant({ workspaceId: key.workspaceId });
    rechecks.set(req, async () => {
      const again = await keys.find(hash);
      if (again === null) return false;
      const fresh: Actor = { ...actor, scopes: again.scopes.filter(isKnownScope) };
      return decide(fresh, route.action, { workspaceId: served }).allowed;
    });
  };
}

/**
 * The console's session cookie (REQ-211), then its role (REQ-213). The membership and grants
 * are read on every request, like the session, so a role change or a removal takes effect on
 * the next one. The route's workflow is looked up only when it could change the answer: a
 * workflow grant could allow what the role doesn't, or a project grant could deny what it does.
 */
async function sessionAuth(
  deps: {
    readonly sessions: SessionVerifier;
    readonly access: AccessResolver;
    readonly events: SecurityEventSink | null;
    readonly rateLimiter: RateLimiter | null;
    readonly countOrg: (req: FastifyRequest, reply: FastifyReply) => Promise<boolean>;
    readonly routePermissions: Cache<RoutePermission> | undefined;
  },
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const { sessions, access, events, rateLimiter, countOrg, routePermissions } = deps;
  const token = sessionTokenFrom(req.headers.cookie);
  if (token === null) {
    if (sessionCookieSent(req.headers.cookie)) {
      events?.record(req, 'session_rejected', { reason: 'malformed_cookie' });
    }
    return unauthorized(reply);
  }
  const multi = tenancyMode() === 'multi';
  if (multi) {
    // A session spans the user's workspaces, so each request names the one it acts in; the
    // session's limits and the membership are read there (REQ-710). Single mode ignores it.
    const workspaceId = requestedWorkspace(req);
    if (workspaceId === null) {
      return reply.code(ERROR_STATUS.invalid_request).send(
        errorBody({
          code: 'invalid_request',
          message: `A signed-in request needs the ${WORKSPACE_HEADER} header naming a workspace`,
        }),
      );
    }
    setRequestTenant({ workspaceId });
  }
  const tokenHash = hashSessionToken(token);
  const found = await sessions.find(tokenHash);
  if (found === null) {
    // Mostly a session that ended on time; a burst of them is a guessed or stolen cookie.
    events?.record(req, 'session_rejected', { reason: 'no_active_session' });
    return unauthorized(reply);
  }
  req.log = req.log.child({ user_id: found.userId, session_id: found.sessionId });
  reply.log = reply.log.child({ user_id: found.userId, session_id: found.sessionId });
  // Multi mode (REQ-787, D-2111): every request a signed-in user makes counts, refused ones too,
  // in one bucket per user however many sessions they open. Single mode's sessions belong to the
  // install's own people and stay unlimited.
  if (multi && rateLimiter !== null) {
    const rate = await rateLimiter.check('session', found.userId);
    if (!rate.allowed) {
      events?.record(req, 'rate_limited', { reason: 'session' });
      return sendRateLimited(reply, rate.retryAfterSeconds);
    }
  }
  if (!csrfHeaderOk(req)) {
    // req.log already carries user_id.
    events?.record(req, 'csrf_rejected', { reason: 'platform_route' });
    return forbidden(reply, `A signed-in change needs the ${CSRF_HEADER}: 1 header`);
  }
  // Caches treat Authorization as private by rule but not cookies, so say it outright.
  void reply.header('cache-control', 'private, no-store');
  const member = await access.accessOf(found.userId);
  if (member === null) {
    events?.record(req, 'session_forbidden', { reason: 'not_member' });
    if (multi) return notFound(reply);
    return forbidden(reply, 'You are not a member of this workspace');
  }
  // Only a member's requests count against the org (REQ-756): a header naming someone else's
  // workspace must not spend that org's allowance.
  if (!(await countOrg(req, reply))) return;
  const enrol = await sessions.requiresTotpEnrolment?.(found.userId, member.role);
  if (enrol !== undefined && enrol !== false) {
    events?.record(req, 'session_forbidden', { reason: 'totp_enrolment_required' });
    return enrol === 'shared_org'
      ? totpEnrolmentRequired(reply)
      : forbidden(reply, TOTP_ENROLMENT_MESSAGE);
  }
  const actor: Actor = {
    kind: 'session',
    sessionId: found.sessionId,
    userId: found.userId,
    workspaceId: access.workspaceId,
    role: member.role,
    grants: member.grants,
    caps: member.caps,
  };
  const route = permissionFor(req.method, req.routeOptions.url, routePermissions);
  if (route === null) {
    events?.record(req, 'session_forbidden', { reason: 'no_session_route' });
    return forbidden(reply, 'Signed-in users can not call this route');
  }
  const resource: Resource = { workspaceId: access.workspaceId };
  let checked = resource;
  let verdict = decide(actor, route.action, resource);
  // A project grant can lower the role on one workflow, so a pass on the workspace isn't enough
  // for a session it could narrow: the route's own workflow decides (REQ-451, D-1183).
  const narrowed = capCouldDeny(actor, route.action);
  if (verdict.allowed && narrowed && route.target === 'runs') {
    verdict = { allowed: false, reason: 'role', role: actor.role };
  } else if (
    route.target !== 'workspace' &&
    route.target !== 'runs' &&
    (narrowed || (!verdict.allowed && grantCouldAllow(actor, route.action)))
  ) {
    const workflowId = await workflowOfRoute(access, route, req.params);
    if (workflowId !== null) {
      checked = { ...resource, workflowId };
      verdict = decide(actor, route.action, checked);
    }
  }
  if (!verdict.allowed) {
    // The role and action, not the target: enough to spot a probing account (REQ-216).
    events?.record(req, 'session_forbidden', { reason: `${verdict.reason}:${route.action}` });
    return forbidden(reply, denialMessage(verdict, route.action));
  }
  if (multi && route.action === 'billing:manage' && !(await isOrgOwner(access, found.userId))) {
    events?.record(req, 'session_forbidden', { reason: 'org_role:billing:manage' });
    return forbidden(reply, BILLING_OWNER_ONLY);
  }
  // Only an allowed request counts as use, so a removed member's polling tab still idles out.
  sessions.touch(found.sessionId);
  if (multi) sessions.rememberWorkspace?.(found.userId, access.workspaceId);
  actors.set(req, actor);
  setRequestTenant({ workspaceId: access.workspaceId });
  // A re-check doesn't count as use: an open stream alone doesn't keep a session alive.
  rechecks.set(req, async () => {
    const again = await sessions.find(tokenHash);
    if (again === null) return false;
    const now = await access.accessOf(again.userId);
    if (now === null) return false;
    const enrolNow = await sessions.requiresTotpEnrolment?.(again.userId, now.role);
    if (enrolNow !== undefined && enrolNow !== false) return false;
    const fresh: Actor = { ...actor, role: now.role, grants: now.grants, caps: now.caps };
    if (!decide(fresh, route.action, checked).allowed) return false;
    return route.action !== 'billing:manage' || !multi || (await isOrgOwner(access, again.userId));
  });
}

/** The workflow a route acts on, from its path; null when the run or approval doesn't exist. */
async function workflowOfRoute(
  access: AccessResolver,
  route: RoutePermission,
  params: unknown,
): Promise<string | null> {
  const param = (name: string): string | null => {
    if (typeof params !== 'object' || params === null || !(name in params)) return null;
    const value: unknown = Reflect.get(params, name);
    return typeof value === 'string' ? value : null;
  };
  switch (route.target) {
    case 'workflow':
      return param('workflowId');
    case 'run': {
      const id = param('runId');
      return id === null ? null : access.workflowOf('run', id);
    }
    case 'approval': {
      const id = param('approvalId');
      return id === null ? null : access.workflowOf('approval', id);
    }
    case 'workspace':
    case 'runs':
      return null;
  }
}

/** The v1 hook, kept for callers that only have the demo token. */
export function createRequireToken(
  token: string,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return createPlatformAuth({ demoToken: token, keys: null });
}
