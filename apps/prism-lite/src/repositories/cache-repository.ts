import type pg from 'pg';
import type { CachedReply, ResponseCache } from '../services/ports.js';

// The exact-match cache in Postgres (REQ-280, D-593). Every statement here is read by hand.

// Live entries only, and only the asking key's: a hash collision across keys still can't leak.
const GET = `
SELECT provider, model, body, prompt_tokens, completion_tokens, route_version
FROM prism.cache
WHERE entry_hash = $1 AND key_id = $2 AND expires_at > now()`;

// Expiry on the database clock, like every other Prism-lite timestamp. A replay of the same
// call refreshes the entry; the key id never changes for a given hash, since it is hashed in.
const PUT = `
INSERT INTO prism.cache (entry_hash, key_id, provider, model, body, prompt_tokens, completion_tokens, expires_at, route_version)
VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8::double precision / 1000), $9)
ON CONFLICT (entry_hash) DO UPDATE SET
  provider = EXCLUDED.provider,
  model = EXCLUDED.model,
  body = EXCLUDED.body,
  prompt_tokens = EXCLUDED.prompt_tokens,
  completion_tokens = EXCLUDED.completion_tokens,
  route_version = EXCLUDED.route_version,
  created_at = now(),
  expires_at = EXCLUDED.expires_at
WHERE prism.cache.key_id = EXCLUDED.key_id`;

// Expired entries in batches; SKIP LOCKED so two gateways purging never wait on each other.
const PURGE = `
DELETE FROM prism.cache
WHERE entry_hash IN (
  SELECT entry_hash FROM prism.cache
  WHERE expires_at <= now()
  ORDER BY expires_at
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)`;

interface CacheRow {
  readonly provider: string;
  readonly model: string;
  readonly body: Record<string, unknown>;
  readonly prompt_tokens: number | null;
  readonly completion_tokens: number | null;
  readonly route_version: number | null;
}

export interface CacheRepository extends ResponseCache {
  /** Deletes up to `limit` expired entries and returns how many it deleted. */
  purge(limit: number): Promise<number>;
}

export function createCacheRepository(pool: pg.Pool): CacheRepository {
  return {
    async get(entryHash, keyId): Promise<CachedReply | undefined> {
      const res = await pool.query<CacheRow>(GET, [entryHash, keyId]);
      const row = res.rows[0];
      if (row === undefined) return undefined;
      return {
        entryHash,
        keyId,
        provider: row.provider,
        model: row.model,
        body: row.body,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        ...(row.route_version === null ? {} : { routeVersion: row.route_version }),
      };
    },
    async put(entry, ttlMs) {
      await pool.query(PUT, [
        entry.entryHash,
        entry.keyId,
        entry.provider,
        entry.model,
        JSON.stringify(entry.body),
        entry.promptTokens,
        entry.completionTokens,
        ttlMs,
        entry.routeVersion ?? null,
      ]);
    },
    async purge(limit) {
      const res = await pool.query(PURGE, [limit]);
      return res.rowCount ?? 0;
    },
  };
}
