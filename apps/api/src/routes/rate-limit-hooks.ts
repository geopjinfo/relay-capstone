import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RateLimiter } from '@relay/platform';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { errorBody } from '../controllers/http-result.js';
import { addressBucket, RATE_LIMITED } from '../lib/rate-limiter.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { DEFAULT_TENANT, runAsTenant } from '../tenancy/request-tenant.js';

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
