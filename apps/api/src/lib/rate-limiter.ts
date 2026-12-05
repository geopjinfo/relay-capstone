import { isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { RUNTIME_SETTINGS } from '@relay/contract';
import { isDatabaseFailure } from '@relay/db';
import type { RateLimitBuckets, RateLimiter, RateScope } from '@relay/platform';
import { DatabaseFailureError } from '@relay/engine';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { errorBody } from '../controllers/http-result.js';
import type { ServiceFailure } from '../services/result.js';
import type { SecurityEventSink } from '../observability/security-events.js';

/** Requests allowed per window, by bucket scope (REQ-260). */
export type RateLimits = Readonly<Record<RateScope, number>>;

export interface RateLimitPolicy {
  readonly windowSeconds: number;
  readonly limits: RateLimits;
}

export const DEFAULT_RATE_LIMITS: RateLimitPolicy = {
  windowSeconds: 60,
  limits: {
    hook_ip: RUNTIME_SETTINGS.hook_ip.default,
    hook_workflow: RUNTIME_SETTINGS.hook_workflow.default,
    api_key: RUNTIME_SETTINGS.api_key.default,
  },
};

/** Every this many checks on one api process starts a sweep of idle buckets. */
export const DEFAULT_SWEEP_EVERY = 500;
/** Rows one sweep statement deletes; a full batch is followed by another, up to the cap. */
export const SWEEP_BATCH = 500;
const SWEEP_MAX_BATCHES = 20;

export type { RateLimiter, RateVerdict } from '@relay/platform';

export interface RateLimiterDeps {
  readonly repo: RateLimitBuckets;
  readonly policy: RateLimitPolicy;
  readonly limitFor?: (scope: RateScope) => Promise<number>;
  /** Called once per refused request; the label set is the scope list. */
  readonly onLimited?: (scope: RateScope) => void;
  /** DEFAULT_SWEEP_EVERY when absent; 0 turns the sweep off (tests). */
  readonly sweepEvery?: number;
  /** A sweep's failure is logged, never the request's problem. */
  readonly log?: { warn(obj: object, msg: string): void };
}

/**
 * A fixed window per bucket in Postgres (D-302): one upsert per check, the database's clock, so
 * every api replica counts into the same window. Over the limit is refused until the window
 * ends; the refused request still counts, so a client that keeps hammering stays refused.
 */
export function createRateLimiter(deps: RateLimiterDeps): RateLimiter {
  const { repo, policy } = deps;
  const sweepEvery = deps.sweepEvery ?? DEFAULT_SWEEP_EVERY;
  let checks = 0;
  let sweeping = false;
  // Idle for two windows: the window is over and nothing has hit it since. A full batch means
  // more are waiting (after a flood of new addresses, say), so it goes again, up to the cap.
  const sweepAll = async (): Promise<void> => {
    for (let i = 0; i < SWEEP_MAX_BATCHES; i++) {
      const deleted = await repo.sweep(policy.windowSeconds * 2, SWEEP_BATCH);
      if (deleted < SWEEP_BATCH) return;
    }
  };
  const sweep = (): void => {
    if (sweeping) return;
    sweeping = true;
    sweepAll()
      .catch((err: unknown) => {
        deps.log?.warn({ err }, 'rate limit sweep failed');
      })
      .finally(() => {
        sweeping = false;
      })
      .catch(() => undefined);
  };
  return {
    async check(scope, id) {
      const limit = deps.limitFor === undefined ? policy.limits[scope] : await deps.limitFor(scope);
      const hit = await repo.hit(scope, id, policy.windowSeconds);
      checks += 1;
      if (sweepEvery > 0 && checks % sweepEvery === 0) sweep();
      if (hit.hits <= limit) return { allowed: true };
      deps.onLimited?.(scope);
      return { allowed: false, retryAfterSeconds: hit.windowLeftSeconds };
    },
  };
}

/**
 * The limiter runs outside a unit of work, so a lost database is mapped here: the request answers
 * 503 database_unavailable, as a failed key lookup does (SAD 9g), not 500.
 */
export function mapDatabaseFailures(repo: RateLimitBuckets): RateLimitBuckets {
  const mapped = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (isDatabaseFailure(err)) throw new DatabaseFailureError(what, { cause: err });
      throw err;
    }
  };
  return {
    hit: (scope, id, windowSeconds) =>
      mapped('rate limit check failed', () => repo.hit(scope, id, windowSeconds)),
    sweep: (olderThan, limit) =>
      mapped('rate limit sweep failed', () => repo.sweep(olderThan, limit)),
  };
}

/**
 * The bucket for a client address. IPv4 is the address. IPv6 is its /64: one subscriber usually
 * holds a whole /64 and can pick any address in it, so a bucket per address would cost nothing
 * to dodge. An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) is its IPv4 address.
 */
export function addressBucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const groups = expandIpv6(ip);
  if (groups === null) return ip;
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const [hi = 0, lo = 0] = groups.slice(6);
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address (zone and embedded IPv4 allowed). */
function expandIpv6(ip: string): number[] | null {
  let text = ip.split('%')[0] ?? '';
  // A trailing dotted IPv4 part is the last two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4 !== null) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail, ...rest] = text.split('::');
  if (rest.length > 0) return null;
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (fill < 0) return null;
  const parts = [...left, ...Array<string>(fill).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const groups = parts.map((p) => Number.parseInt(p, 16));
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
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
    .send(errorBody(RATE_LIMITED));
}

export const RATE_LIMITED: ServiceFailure = {
  code: 'rate_limited',
  message: 'Too many requests. Try again later.',
};

/**
 * The per-address limit on `/hooks/{id}`, as an onRequest hook so a refused request costs no body
 * parse. The address is `req.ip`, which believes forwarded headers only from
 * RELAY_TRUSTED_PROXIES. The per-workflow limit is checked later, once the secret is known to
 * be right (the trigger service's `admitWebhook`), so strangers can't use it up.
 */
export function hookRateLimit(
  limiter: RateLimiter,
  events?: SecurityEventSink,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    const byIp = await limiter.check('hook_ip', addressBucket(req.ip));
    if (!byIp.allowed) {
      events?.record(req, 'rate_limited', { reason: 'hook_ip' });
      return sendRateLimited(reply, byIp.retryAfterSeconds);
    }
  };
}
