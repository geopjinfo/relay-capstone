import { isDatabaseFailure } from '@relay/db';
import { DatabaseFailureError } from '@relay/engine';
import type { RateLimitBuckets } from '@relay/platform';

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
