import type pg from 'pg';
import { z } from 'zod';
import { RELAY_KEY_POLICY, type KeyPolicy, type VirtualKey } from '../domain/keys.js';
import type { ExternalKeyRepository, ExternalKeyView, KeyStore } from '../services/ports.js';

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
  origin: z.enum(['relay', 'showcase', 'external']),
  max_retries: z.number().int().min(0),
  semantic_cache: z.boolean(),
  stream: z.boolean(),
});

const ExternalRow = z.object({
  id: z.string(),
  label: z.string(),
  allowed_models: z.array(z.string()),
  rpm_limit: z.number().int(),
  budget: z.string().regex(/^\d+$/),
  spent: z.string().regex(/^\d+$/),
  created_at: z.date(),
  revoked_at: z.date().nullable(),
});

const EXTERNAL_COLUMNS = `
  k.id, k.label, k.allowed_models, k.rpm_limit, k.monthly_budget_micros::text AS budget,
  coalesce(u.spent_micros, 0)::text AS spent, k.created_at, k.revoked_at
FROM prism.keys k
LEFT JOIN prism.usage u ON u.key_id = k.id AND u.month = date_trunc('month', now() AT TIME ZONE 'UTC')::date`;

const toView = (row: unknown): ExternalKeyView => {
  const r = ExternalRow.parse(row);
  return {
    id: r.id,
    label: r.label,
    routes: r.allowed_models,
    rpmLimit: r.rpm_limit,
    monthlyBudgetMicros: BigInt(r.budget),
    spentMicros: BigInt(r.spent),
    createdAt: r.created_at.toISOString(),
    revokedAt: r.revoked_at === null ? null : r.revoked_at.toISOString(),
  };
};

/** One READ COMMITTED transaction; a client whose rollback failed is discarded, not reused. */
async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

const INSERT_EXTERNAL = `
INSERT INTO prism.keys (
  id, key_hash, enabled, allowed_models, rpm_limit, monthly_budget_micros, origin, workspace_id, label
)
SELECT $1, $2, true, $3, $4, $5, 'external', $6, $7
WHERE (
  SELECT count(*) FROM prism.keys
  WHERE origin = 'external' AND workspace_id = $6 AND revoked_at IS NULL
) < $8
RETURNING id`;

// RETURNING carries the new revoked_at: the outer SELECT of a data-modifying CTE reads the
// table as it was before the UPDATE.
const REVOKE_EXTERNAL = `
WITH changed AS (
  UPDATE prism.keys
  SET enabled = false, revoked_at = coalesce(revoked_at, now())
  WHERE id = $2 AND workspace_id = $1 AND origin = 'external'
  RETURNING id, label, allowed_models, rpm_limit, monthly_budget_micros, created_at, revoked_at
)
SELECT k.id, k.label, k.allowed_models, k.rpm_limit, k.monthly_budget_micros::text AS budget,
  coalesce(u.spent_micros, 0)::text AS spent, k.created_at, k.revoked_at
FROM changed k
LEFT JOIN prism.usage u ON u.key_id = k.id AND u.month = date_trunc('month', now() AT TIME ZONE 'UTC')::date`;

export function createExternalKeyRepository(pool: pg.Pool): ExternalKeyRepository {
  return {
    insert: (key, maxActive) =>
      inTransaction(pool, async (client) => {
        // Serialises mints per workspace, so the count below can't be passed twice at once.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `prism.keys:${key.workspaceId}`,
        ]);
        const res = await client.query(INSERT_EXTERNAL, [
          key.id,
          key.keyHash,
          key.routes,
          key.rpmLimit,
          key.monthlyBudgetMicros.toString(),
          key.workspaceId,
          key.label,
          maxActive,
        ]);
        if (res.rowCount !== 1) return 'key_limit' as const;
        const view = await client.query(`SELECT ${EXTERNAL_COLUMNS} WHERE k.id = $1`, [key.id]);
        return toView(view.rows[0]);
      }),
    async list(workspaceId) {
      const res = await pool.query(
        `SELECT ${EXTERNAL_COLUMNS}
         WHERE k.origin = 'external' AND k.workspace_id = $1
         ORDER BY k.created_at DESC, k.id`,
        [workspaceId],
      );
      return res.rows.map(toView);
    },
    async revoke(workspaceId, id) {
      const res = await pool.query(REVOKE_EXTERNAL, [workspaceId, id]);
      return res.rows[0] === undefined ? undefined : toView(res.rows[0]);
    },
  };
}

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
