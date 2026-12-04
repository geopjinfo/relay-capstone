import { createHash } from 'node:crypto';
import type { RateLimitBuckets, RateScope } from '@relay/platform';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/** What a bucket counts (REQ-260). */
export const RATE_SCOPES = ['hook_ip', 'hook_workflow', 'api_key'] as const;
export type { RateHit, RateScope } from '@relay/platform';
export type RateLimitRepository = RateLimitBuckets;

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
