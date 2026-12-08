import type pg from 'pg';
import { z } from 'zod';
import { RELAY_KEY_POLICY, type KeyPolicy, type VirtualKey } from '../domain/keys.js';
import type { ExternalKeyRepository, ExternalKeyView, KeyStore } from '../domain/ports.js';

const KEY_COLUMNS = `
SELECT id, workspace_id, enabled, allowed_models, rpm_limit, monthly_budget_micros::text AS budget,
  origin, max_retries, semantic_cache, stream
FROM prism.keys`;
const FIND = `${KEY_COLUMNS} WHERE key_hash = $1`;
const FIND_BY_ID = `${KEY_COLUMNS} WHERE id = $1`;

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

// Both writes go through the migration's SECURITY DEFINER functions (D-1610): the gateway login
// holds no INSERT or UPDATE on prism.keys, and the active-key limit is checked inside, under a
// per-workspace lock.
const MINT_EXTERNAL = `SELECT prism.mint_external_key($1, $2, $3, $4, $5, $6, $7) AS minted`;
const REVOKE_EXTERNAL = `SELECT prism.revoke_external_key($1, $2) AS found`;
const Minted = z.object({ minted: z.boolean() });
const Found = z.object({ found: z.boolean() });

/** The admin list's page: newest first, revoked keys after active ones. */
export const EXTERNAL_LIST_LIMIT = 100;

export function createExternalKeyRepository(pool: pg.Pool): ExternalKeyRepository {
  return {
    insert: (key) =>
      inTransaction(pool, async (client) => {
        const res = await client.query(MINT_EXTERNAL, [
          key.id,
          key.keyHash,
          key.workspaceId,
          key.label,
          key.routes,
          key.rpmLimit,
          key.monthlyBudgetMicros.toString(),
        ]);
        if (!Minted.parse(res.rows[0]).minted) return 'key_limit' as const;
        const view = await client.query(`SELECT ${EXTERNAL_COLUMNS} WHERE k.id = $1`, [key.id]);
        return toView(view.rows[0]);
      }),
    async list(workspaceId) {
      const res = await pool.query(
        `SELECT ${EXTERNAL_COLUMNS}
         WHERE k.origin = 'external' AND k.workspace_id = $1
         ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC, k.id
         LIMIT $2`,
        [workspaceId, EXTERNAL_LIST_LIMIT],
      );
      return res.rows.map(toView);
    },
    revoke: (workspaceId, id) =>
      inTransaction(pool, async (client) => {
        const res = await client.query(REVOKE_EXTERNAL, [workspaceId, id]);
        if (!Found.parse(res.rows[0]).found) return undefined;
        const view = await client.query(
          `SELECT ${EXTERNAL_COLUMNS} WHERE k.id = $1 AND k.workspace_id = $2`,
          [id, workspaceId],
        );
        return toView(view.rows[0]);
      }),
  };
}

export interface KeyRepository extends KeyStore {
  /** By id, for a call the gateway makes on a key's behalf (REQ-426); never for a caller. */
  findById(id: string): Promise<VirtualKey | undefined>;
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

function toKey(row: unknown): VirtualKey {
  const r = KeyRow.parse(row);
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
}

export function createKeyRepository(pool: pg.Pool | pg.PoolClient): KeyRepository {
  return {
    async findByHash(hash) {
      const res = await pool.query(FIND, [hash]);
      return res.rows[0] === undefined ? undefined : toKey(res.rows[0]);
    },
    async findById(id) {
      const res = await pool.query(FIND_BY_ID, [id]);
      return res.rows[0] === undefined ? undefined : toKey(res.rows[0]);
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
