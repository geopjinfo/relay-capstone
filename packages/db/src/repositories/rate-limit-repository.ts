import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** What a bucket counts (REQ-260). */
export const RATE_SCOPES = ['hook_ip', 'hook_workflow', 'api_key'] as const;
export type RateScope = (typeof RATE_SCOPES)[number];

export interface RateHit {
  /** Hits in the current window, this one included. */
  readonly hits: number;
  /** Whole seconds until the window ends, at least 1. */
  readonly windowLeftSeconds: number;
}

export interface RateLimitRepository {
  /**
   * Counts one hit on the bucket and returns the window's count. The count and the window reset
   * are one statement, so concurrent hits on one bucket can't both start a new window.
   */
  hit(scope: RateScope, id: string, windowSeconds: number): Promise<RateHit>;
  /** Deletes up to `limit` buckets not hit for over `olderThanSeconds`. */
  sweep(olderThanSeconds: number, limit: number): Promise<number>;
}

const secs = (n: number) => sql`make_interval(secs => ${n})`;

/** The bucket's key: the scope is part of the hash, so an IP and a key id never share a bucket. */
export function bucketKey(scope: RateScope, id: string): Buffer {
  return createHash('sha256').update(`${scope}:${id}`, 'utf8').digest();
}

/**
 * Buckets are per client, workflow or key, not workspace rows, so there is no workspace scope
 * here (like login_throttle). Every time is the database's, so api replicas share one window.
 */
export function createRateLimitRepository(db: Kysely<Database>): RateLimitRepository {
  return {
    async hit(scope, id, windowSeconds) {
      const expired = sql`b.window_started_at <= now() - ${secs(windowSeconds)}`;
      const res = await sql<{ hits: number; window_left: number }>`
        INSERT INTO rate_limit_buckets AS b (bucket_sha256, scope, hits)
        VALUES (${bucketKey(scope, id)}, ${scope}, 1)
        ON CONFLICT (bucket_sha256) DO UPDATE SET
          window_started_at = CASE WHEN ${expired} THEN now() ELSE b.window_started_at END,
          hits = CASE WHEN ${expired} THEN 1 ELSE b.hits + 1 END,
          updated_at = now()
        RETURNING
          b.hits,
          ceil(extract(epoch FROM b.window_started_at + ${secs(windowSeconds)} - now()))::int
            AS window_left`.execute(db);
      const row = res.rows[0];
      if (row === undefined) throw new Error('rate_limit_buckets upsert returned no row');
      return { hits: row.hits, windowLeftSeconds: Math.max(1, row.window_left) };
    },

    async sweep(olderThan, limit) {
      // SKIP LOCKED, so a sweep never waits on a hit's row or on another replica's sweep.
      const res = await sql`
        DELETE FROM rate_limit_buckets WHERE bucket_sha256 IN (
          SELECT bucket_sha256 FROM rate_limit_buckets
          WHERE updated_at < now() - ${secs(olderThan)}
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )`.execute(db);
      return Number(res.numAffectedRows ?? 0n);
    },
  };
}
