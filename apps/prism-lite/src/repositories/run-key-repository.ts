import type pg from 'pg';
import { z } from 'zod';

export interface RunKeyRepository {
  /** Adds or replaces the workspace's run key through prism.set_run_key; answers the key id. */
  set(
    workspaceId: string,
    keyHash: string,
    limits: { readonly rpmLimit: number; readonly monthlyBudgetMicros: number },
  ): Promise<string>;
}

const Row = z.object({ id: z.string().min(1) });

export function createRunKeyRepository(pool: pg.Pool): RunKeyRepository {
  return {
    async set(workspaceId, keyHash, limits) {
      const res = await pool.query('SELECT prism.set_run_key($1, $2, $3, $4::bigint) AS id', [
        workspaceId,
        keyHash,
        limits.rpmLimit,
        String(limits.monthlyBudgetMicros),
      ]);
      return Row.parse(res.rows[0]).id;
    },
  };
}
