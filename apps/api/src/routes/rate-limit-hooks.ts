import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RateLimiter } from '@relay/platform';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { errorBody } from '../controllers/http-result.js';
import { addressBucket, RATE_LIMITED } from '../lib/rate-limiter.js';
import { hashSessionToken, sessionTokenFrom, type SessionVerifier } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import {
  DEFAULT_TENANT,
  runAsTenant,
  tenancyMode,
  tenantOrDefault,
} from '../tenancy/request-tenant.js';

/** The 429 every limited route answers, with the seconds until its window ends. */
export async function sendRateLimited(
  reply: FastifyReply,
  retryAfterSeconds: number,
): Promise<void> {
  await reply
    .code(ERROR_STATUS.rate_limited)
    .header('retry-after', String(retryAfterSeconds))
    .header('cache-control', 'no-store')
    .send(errorBody(RATE_LIMITED));
}

/**
 * The per-address limit on `/hooks/{id}`, as an onRequest hook so a refused request costs no body
 * parse. The address is `req.ip`, which believes forwarded headers only from
 * RELAY_TRUSTED_PROXIES. The per-workflow limit is checked later, once the secret is known to
 * be right (the trigger service's `admitWebhook`), so strangers can't use it up. Also guards
 * `/capture/{token}`, which has no tenant at all.
 */
export function hookRateLimit(
  limiter: RateLimiter,
  events?: SecurityEventSink,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    // Runs before any tenant is known (REQ-766), so the limit is the install's: the default
    // workspace's settings, which no tenant can raise for the ingress they all share.
    const byIp = await runAsTenant(DEFAULT_TENANT, () =>
      limiter.check('hook_ip', addressBucket(req.ip)),
    );
    if (!byIp.allowed) {
      events?.record(req, 'rate_limited', { reason: 'hook_ip' });
      return sendRateLimited(reply, byIp.retryAfterSeconds);
    }
  };
}

/**
 * Counts one request of a signed-in user against their `session` bucket (REQ-787); over the limit
 * it answers the 429 and returns false. The bucket is keyed by user alone and its limit and window
 * come from env, so the workspace a request names never changes which bucket it hits (D-2625).
 */
export async function admitSession(
  limiter: RateLimiter,
  events: SecurityEventSink | null | undefined,
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): Promise<boolean> {
  const rate = await limiter.check('session', userId);
  if (rate.allowed) return true;
  events?.record(req, 'rate_limited', { reason: 'session' });
  await sendRateLimited(reply, rate.retryAfterSeconds);
  return false;
}

/**
 * The session limit on the cookie routes outside the platform group (org, account, access,
 * provider linking; D-2625), as an onRequest hook. Their controllers still read the session and
 * answer their own 401, so a missing or unknown cookie is left to them and not counted.
 */
export function sessionCookieRateLimit(deps: {
  readonly sessions: Pick<SessionVerifier, 'find'>;
  readonly limiter: RateLimiter | null;
  readonly events?: SecurityEventSink | null;
}): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    const { limiter } = deps;
    if (limiter === null || tenancyMode() !== 'multi') return;
    const token = sessionTokenFrom(req.headers.cookie);
    if (token === null) return;
    // No workspace on these routes: the session is judged by the default lifetimes, as the
    // controllers' own read (the login service) judges it.
    await runAsTenant(tenantOrDefault(), async () => {
      const found = await deps.sessions.find(hashSessionToken(token));
      if (found === null) return;
      await admitSession(limiter, deps.events, req, reply, found.userId);
    });
  };
}
