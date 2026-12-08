import type pg from 'pg';
import type { SemanticEntry, SemanticScope, SemanticStore } from '../domain/cache/semantic.js';

// The semantic cache in Postgres (REQ-524, D-1723). Every statement here is read by hand.

const COLUMNS = `prompt_hash, embedding, provider, model, body, prompt_tokens, completion_tokens`;

// Every read names the key, scope and embedding model, so no statement can serve another
// key's entry. The exact read walks the unique key; the vectors read walks semantic_cache_scope
// and carries no answer bodies; the winner's body is read alone by id.
const EXACT = `
SELECT ${COLUMNS}
FROM prism.semantic_cache
WHERE key_id = $1 AND scope_hash = $2 AND embed_model = $3 AND prompt_hash = $4
  AND expires_at > now()`;

const VECTORS = `
SELECT id::text AS id, embedding
FROM prism.semantic_cache
WHERE key_id = $1 AND scope_hash = $2 AND embed_model = $3 AND expires_at > now()
ORDER BY created_at DESC, id DESC
LIMIT $4`;

const ENTRY = `
SELECT ${COLUMNS}
FROM prism.semantic_cache
WHERE id = $4::bigint AND key_id = $1 AND scope_hash = $2 AND embed_model = $3
  AND expires_at > now()`;

// Expiry on the database clock. The key id is part of the conflict target, so a put can only
// ever replace the same key's entry.
const PUT = `
INSERT INTO prism.semantic_cache
  (key_id, scope_hash, embed_model, prompt_hash, embedding, provider, model, body,
   prompt_tokens, completion_tokens, expires_at)
VALUES ($1, $2, $3, $4, $5::real[], $6, $7, $8, $9, $10,
  now() + make_interval(secs => $11::double precision / 1000))
ON CONFLICT ON CONSTRAINT semantic_cache_prompt DO UPDATE SET
  embedding = EXCLUDED.embedding,
  provider = EXCLUDED.provider,
  model = EXCLUDED.model,
  body = EXCLUDED.body,
  prompt_tokens = EXCLUDED.prompt_tokens,
  completion_tokens = EXCLUDED.completion_tokens,
  created_at = now(),
  expires_at = EXCLUDED.expires_at`;

// Expired entries in batches; SKIP LOCKED so two gateways purging never wait on each other.
const PURGE = `
DELETE FROM prism.semantic_cache
WHERE id IN (
  SELECT id FROM prism.semantic_cache
  WHERE expires_at <= now()
  ORDER BY expires_at
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)`;

interface VectorRow {
  readonly id: string;
  readonly embedding: readonly number[];
}

interface Row {
  readonly prompt_hash: string;
  readonly embedding: readonly number[];
  readonly provider: string;
  readonly model: string;
  readonly body: Record<string, unknown>;
  readonly prompt_tokens: number | null;
  readonly completion_tokens: number | null;
}

function entryOf(row: Row): SemanticEntry {
  return {
    promptHash: row.prompt_hash,
    embedding: Float32Array.from(row.embedding),
    provider: row.provider,
    model: row.model,
    body: row.body,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
  };
}

const scopeParams = (scope: SemanticScope) => [scope.keyId, scope.scopeHash, scope.embedModel];

export interface SemanticCacheRepository extends SemanticStore {
  /** Deletes up to `limit` expired entries and returns how many it deleted. */
  purge(limit: number): Promise<number>;
}

export function createSemanticCacheRepository(pool: pg.Pool): SemanticCacheRepository {
  return {
    async exact(scope, promptHash) {
      const res = await pool.query<Row>(EXACT, [...scopeParams(scope), promptHash]);
      const row = res.rows[0];
      return row === undefined ? undefined : entryOf(row);
    },
    async vectors(scope, limit) {
      const res = await pool.query<VectorRow>(VECTORS, [...scopeParams(scope), limit]);
      return res.rows.map((r) => ({ id: r.id, embedding: Float32Array.from(r.embedding) }));
    },
    async entry(scope, id) {
      const res = await pool.query<Row>(ENTRY, [...scopeParams(scope), id]);
      const row = res.rows[0];
      return row === undefined ? undefined : entryOf(row);
    },
    async put(scope, entry, ttlMs) {
      await pool.query(PUT, [
        scope.keyId,
        scope.scopeHash,
        scope.embedModel,
        entry.promptHash,
        Array.from(entry.embedding),
        entry.provider,
        entry.model,
        JSON.stringify(entry.body),
        entry.promptTokens,
        entry.completionTokens,
        ttlMs,
      ]);
    },
    async purge(limit) {
      const res = await pool.query(PURGE, [limit]);
      return res.rowCount ?? 0;
    },
  };
}
