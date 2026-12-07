import type { RateLimitBuckets } from '@relay/platform';

export interface FailoverOptions {
  /** After a Redis failure, checks skip Redis for this long, so a hung server costs one timeout. */
  readonly retryAfterMs?: number;
  readonly now?: () => number;
  /** Called once per failed Redis call, with the error that sent the check to Postgres. */
  readonly onFallback: (err: unknown) => void;
}

export const DEFAULT_RETRY_AFTER_MS = 1_000;

/**
 * Redis counts while it answers and the Postgres buckets count while it doesn't, so a Redis outage
 * keeps limits on instead of failing every request or none. A client whose checks straddle the
 * switch can get up to one extra quota, since the two stores count separately.
 */
export function failoverBuckets(
  primary: RateLimitBuckets,
  fallback: RateLimitBuckets,
  opts: FailoverOptions,
): RateLimitBuckets {
  const now = opts.now ?? Date.now;
  const retryAfterMs = opts.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS;
  let skipUntil = 0;
  return {
    async hit(scope, id, windowSeconds) {
      if (now() >= skipUntil) {
        try {
          return await primary.hit(scope, id, windowSeconds);
        } catch (err) {
          skipUntil = now() + retryAfterMs;
          opts.onFallback(err);
        }
      }
      return fallback.hit(scope, id, windowSeconds);
    },
    // Redis expires its own buckets; the Postgres ones written during an outage still need it.
    sweep: (olderThanSeconds, limit) => fallback.sweep(olderThanSeconds, limit),
  };
}
