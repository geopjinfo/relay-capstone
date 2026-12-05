import type pg from 'pg';
import type { VirtualKey } from '../domain/keys.js';
import type { KeyStore } from '../services/ports.js';

const FIND = `
SELECT id, workspace_id, enabled, allowed_models, rpm_limit, monthly_budget_micros::text AS budget
FROM prism.keys
WHERE key_hash = $1`;

const UPSERT = `
INSERT INTO prism.keys (id, key_hash, enabled, allowed_models, rpm_limit, monthly_budget_micros, workspace_id)
VALUES ($1, $2, true, $3, $4, $5, $6)
ON CONFLICT (id) DO UPDATE SET
  key_hash = EXCLUDED.key_hash,
  allowed_models = EXCLUDED.allowed_models,
  rpm_limit = EXCLUDED.rpm_limit,
  monthly_budget_micros = EXCLUDED.monthly_budget_micros,
  workspace_id = EXCLUDED.workspace_id`;

interface KeyRow {
  readonly id: string;
  readonly workspace_id: string | null;
  readonly enabled: boolean;
  readonly allowed_models: string[];
  readonly rpm_limit: number;
  readonly budget: string;
}

export interface KeyRepository extends KeyStore {
  upsert(key: Omit<VirtualKey, 'enabled'> & { readonly keyHash: string }): Promise<void>;
}

export function createKeyRepository(pool: pg.Pool): KeyRepository {
  return {
    async findByHash(hash) {
      const res = await pool.query<KeyRow>(FIND, [hash]);
      const r = res.rows[0];
      if (r === undefined) return undefined;
      return {
        id: r.id,
        ...(r.workspace_id === null ? {} : { workspaceId: r.workspace_id }),
        enabled: r.enabled,
        allowedModels: r.allowed_models,
        rpmLimit: r.rpm_limit,
        monthlyBudgetMicros: BigInt(r.budget),
      };
    },
    async upsert(key) {
      await pool.query(UPSERT, [
        key.id,
        key.keyHash,
        key.allowedModels,
        key.rpmLimit,
        key.monthlyBudgetMicros.toString(),
        key.workspaceId ?? null,
      ]);
    },
  };
}
