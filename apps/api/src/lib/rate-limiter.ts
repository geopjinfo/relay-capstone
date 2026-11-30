import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RateLimitRepository, RateScope } from '@relay/db';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { errorBody } from '../controllers/http-result.js';

/** Requests allowed per window, by bucket scope (REQ-260). */
export type RateLimits = Readonly<Record<RateScope, number>>;

export interface RateLimitPolicy {
  readonly windowSeconds: number;
  readonly limits: RateLimits;
}

export const DEFAULT_RATE_LIMITS: RateLimitPolicy = {
  windowSeconds: 60,
  limits: { hook_ip: 300, hook_workflow: 600, api_key: 600 },
};

export type RateVerdict =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface RateLimiter {
  /** Counts one request on the bucket and says whether it may go ahead. */
  check(scope: RateScope, id: string): Promise<RateVerdict>;
}

export interface RateLimiterDeps {
  readonly repo: RateLimitRepository;
  readonly policy: RateLimitPolicy;
  /** Called once per refused request; the label set is the scope list. */
  readonly onLimited?: (scope: RateScope) => void;
  /**
   * Every this many checks on one api process also sweeps idle buckets, so the table stays
   * small without a job. 0 turns the sweep off (tests).
   */
  readonly sweepEvery?: number;
  /** A sweep's failure is logged, never the request's problem. */
  readonly log?: { warn(obj: object, msg: string): void };
}

const SWEEP_BATCH = 100;

/**
 * A fixed window per bucket in Postgres (D-302): one upsert per check, the database's clock, so
 * every api replica counts into the same window. Over the limit is refused until the window
 * ends; the refused request still counts, so a client that keeps hammering stays refused.
 */
export function createRateLimiter(deps: RateLimiterDeps): RateLimiter {
  const { repo, policy } = deps;
  const sweepEvery = deps.sweepEvery ?? 500;
  let checks = 0;
  const sweep = (): void => {
    // Idle for two windows: the window is over and nothing has hit it since.
    repo.sweep(policy.windowSeconds * 2, SWEEP_BATCH).catch((err: unknown) => {
      deps.log?.warn({ err }, 'rate limit sweep failed');
    });
  };
  return {
    async check(scope, id) {
      const hit = await repo.hit(scope, id, policy.windowSeconds);
      checks += 1;
      if (sweepEvery > 0 && checks % sweepEvery === 0) sweep();
      if (hit.hits <= policy.limits[scope]) return { allowed: true };
      deps.onLimited?.(scope);
      return { allowed: false, retryAfterSeconds: hit.windowLeftSeconds };
    },
  };
}

/** The 429 every limited route answers, with the seconds until its window ends. */
export async function sendRateLimited(
  reply: FastifyReply,
  retryAfterSeconds: number,
): Promise<void> {
  await reply
    .code(ERROR_STATUS.rate_limited)
    .header('retry-after', String(retryAfterSeconds))
    .header('cache-control', 'no-store')
    .send(errorBody({ code: 'rate_limited', message: 'Too many requests. Try again later.' }));
}

/**
 * The `/hooks/{id}` limits, as an onRequest hook so a refused request costs no body parse:
 * first the client address (`req.ip`, which believes forwarded headers only from
 * RELAY_TRUSTED_PROXIES), then the workflow.
 */
export function hookRateLimit(
  limiter: RateLimiter,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    const byIp = await limiter.check('hook_ip', req.ip);
    if (!byIp.allowed) return sendRateLimited(reply, byIp.retryAfterSeconds);
    // onRequest runs before params validation, so the id is read as the router matched it.
    const byWorkflow = await limiter.check('hook_workflow', paramOf(req.params, 'workflowId'));
    if (!byWorkflow.allowed) return sendRateLimited(reply, byWorkflow.retryAfterSeconds);
  };
}

function paramOf(params: unknown, name: string): string {
  if (typeof params !== 'object' || params === null) return '';
  const value: unknown = Reflect.get(params, name);
  return typeof value === 'string' ? value : '';
}
