import type pg from 'pg';
import { z } from 'zod';
import { RELAY_KEY_POLICY, type KeyPolicy, type VirtualKey } from '../domain/keys.js';
import type { KeyStore } from '../services/ports.js';

const FIND = `
SELECT id, workspace_id, enabled, allowed_models, rpm_limit, monthly_budget_micros::text AS budget,
  origin, max_retries, semantic_cache, stream
FROM prism.keys
WHERE key_hash = $1`;

// The policy is set on insert and on every upsert, so a re-seed can't leave an old policy behind.
const UPSERT = `
INSERT INTO prism.keys (
  id, key_hash, enabled, allowed_models, rpm_limit, monthly_budget_micros,
  origin, max_retries, semantic_cache, stream, workspace_id
)
VALUES ($1, $2, true, $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (id) DO UPDATE SET
  key_hash = EXCLUDED.key_hash,
  allowed_models = EXCLUDED.allowed_models,
  rpm_limit = EXCLUDED.rpm_limit,
  monthly_budget_micros = EXCLUDED.monthly_budget_micros,
  origin = EXCLUDED.origin,
  max_retries = EXCLUDED.max_retries,
  semantic_cache = EXCLUDED.semantic_cache,
  stream = EXCLUDED.stream,
  workspace_id = EXCLUDED.workspace_id`;

// A row the CHECKs would refuse can't be read back, but a schema drift should fail loudly.
const KeyRow = z.object({
  id: z.string(),
  workspace_id: z.string().nullable(),
  enabled: z.boolean(),
  allowed_models: z.array(z.string()),
  rpm_limit: z.number().int(),
  budget: z.string().regex(/^\d+$/),
  origin: z.enum(['relay', 'showcase']),
  max_retries: z.number().int().min(0),
  semantic_cache: z.boolean(),
  stream: z.boolean(),
});

export interface KeyRepository extends KeyStore {
  upsert(
    key: Omit<VirtualKey, 'enabled' | 'policy'> & {
      readonly keyHash: string;
      /** Relay's policy when absent. */
      readonly policy?: KeyPolicy;
    },
  ): Promise<void>;
  /** Whether any `showcase` key exists; a production gateway refuses to start if so (D-1091). */
  hasShowcaseKeys(): Promise<boolean>;
}

export function createKeyRepository(pool: pg.Pool | pg.PoolClient): KeyRepository {
  return {
    async findByHash(hash) {
      const res = await pool.query(FIND, [hash]);
      if (res.rows[0] === undefined) return undefined;
      const r = KeyRow.parse(res.rows[0]);
      return {
        id: r.id,
        ...(r.workspace_id === null ? {} : { workspaceId: r.workspace_id }),
        enabled: r.enabled,
        allowedModels: r.allowed_models,
        rpmLimit: r.rpm_limit,
        monthlyBudgetMicros: BigInt(r.budget),
        policy: {
          origin: r.origin,
          maxRetries: r.max_retries,
          semanticCache: r.semantic_cache,
          stream: r.stream,
        },
      };
    },
    async hasShowcaseKeys() {
      const res = await pool.query(
        `SELECT EXISTS (SELECT 1 FROM prism.keys WHERE origin = 'showcase') AS found`,
      );
      return z.object({ found: z.boolean() }).parse(res.rows[0]).found;
    },
    async upsert(key) {
      const policy = key.policy ?? RELAY_KEY_POLICY;
      await pool.query(UPSERT, [
        key.id,
        key.keyHash,
        key.allowedModels,
        key.rpmLimit,
        key.monthlyBudgetMicros.toString(),
        policy.origin,
        policy.maxRetries,
        policy.semanticCache,
        policy.stream,
        key.workspaceId ?? null,
      ]);
    },
  };
}
