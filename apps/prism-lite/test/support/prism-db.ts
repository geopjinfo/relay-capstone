import pg from 'pg';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { hashKey, RELAY_KEY_POLICY, type VirtualKey } from '../../src/domain/keys.js';
import { migratePrism } from '../../src/migrate.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';

export interface PrismDb extends TestDatabase {
  /** A wider pool than the fixture one, so parallel tests really run in parallel. */
  readonly wide: pg.Pool;
  seedKey(key: string, over?: Partial<VirtualKey>): Promise<VirtualKey>;
}

/** A fresh database with Prism-lite's schema migrated into it, beside Relay's. */
export async function createPrismDb(): Promise<PrismDb> {
  const db = await createTestDatabase();
  await migratePrism({ databaseUrl: db.url });
  const wide = new pg.Pool({ connectionString: db.url, max: 30 });
  wide.on('error', () => undefined);
  let n = 0;
  return {
    ...db,
    wide,
    async seedKey(key, over = {}) {
      n += 1;
      const vk: VirtualKey = {
        id: `key-${String(n)}`,
        enabled: true,
        allowedModels: ['fast', 'smart'],
        rpmLimit: 1_000,
        monthlyBudgetMicros: 1_000_000n,
        policy: RELAY_KEY_POLICY,
        ...over,
      };
      await createKeyRepository(db.pool).upsert({ ...vk, keyHash: hashKey(key) });
      if (!vk.enabled)
        await db.pool.query('UPDATE prism.keys SET enabled = false WHERE id = $1', [vk.id]);
      return vk;
    },
    async drop() {
      await wide.end();
      await db.drop();
    },
  };
}

export async function usage(pool: pg.Pool, keyId: string) {
  const res = await pool.query<{ spent: string; reserved: string }>(
    'SELECT spent_micros::text AS spent, reserved_micros::text AS reserved FROM prism.usage WHERE key_id = $1',
    [keyId],
  );
  const r = res.rows[0];
  return r === undefined ? undefined : { spent: BigInt(r.spent), reserved: BigInt(r.reserved) };
}

/** Waits out the end of a minute, so a rate test never straddles two windows. */
export async function awayFromMinuteEdge(): Promise<void> {
  const s = new Date().getUTCSeconds();
  if (s >= 50) await new Promise((r) => setTimeout(r, (61 - s) * 1_000));
}

/** Takes 0022 back out, so a test can re-run an earlier migration (checkOrder refuses gaps). */
// Undoes 0023_semantic_cache, so a test can undo 0022 under it without leaving a later migration run.
export const UNDO_0023 = `
  DROP TABLE prism.semantic_cache;
  DELETE FROM prism.pgmigrations WHERE name = '0023_semantic_cache';
`;

export const UNDO_0022 = `
  DROP FUNCTION prism.mint_external_key(text, text, text, text, text[], integer, bigint);
  DROP FUNCTION prism.revoke_external_key(text, text);
  DROP INDEX prism.keys_external_workspace, prism.keys_external_active;
  ALTER TABLE prism.keys
    DROP CONSTRAINT keys_external_shape, DROP CONSTRAINT keys_revoked_disabled,
    DROP COLUMN label, DROP COLUMN revoked_at,
    DROP CONSTRAINT keys_origin_check,
    ADD CONSTRAINT keys_origin_check CHECK (origin IN ('relay', 'showcase'));
  DELETE FROM prism.pgmigrations WHERE name = '0022_external_keys';
`;

/** Takes 0024 back out, so a test can re-run an earlier migration (checkOrder refuses gaps). */
export const UNDO_0024 = `ALTER TABLE prism.workspace_routes DROP COLUMN requires; DELETE FROM prism.pgmigrations WHERE name = '0024_route_requirements';`;

/** Takes 0025 back out, before UNDO_0024, so a test can re-run an earlier migration. */
export const UNDO_0025 = `ALTER TABLE prism.workspace_routes DROP COLUMN cache; DELETE FROM prism.pgmigrations WHERE name = '0025_route_cache';`;

/** Takes 0029 and 0028 back out, first of the undos, so a test can re-run an earlier migration. */
export const UNDO_0028 = `
  DROP FUNCTION prism.purge_retention_batch(text, integer, integer);
  DELETE FROM prism.pgmigrations WHERE name = '0029_workspace_retention';
  DROP TRIGGER capture_settings_updated_at ON prism.capture_settings;
  DROP FUNCTION prism.touch_capture_settings();
  DELETE FROM prism.pgmigrations WHERE name = '0028_capture_settings_updated_at';
`;

/** Takes 0027 back out, after UNDO_0028, putting back the full search indexes 0008 built. */
export const UNDO_0027 = `
  DROP INDEX prism.requests_step_key_partial, prism.requests_trace_partial;
  CREATE INDEX requests_step_key ON prism.requests (idempotency_key text_pattern_ops);
  CREATE INDEX requests_trace ON prism.requests (trace_id);
  DELETE FROM prism.pgmigrations WHERE name = '0027_partial_search_indexes';
`;

/** Takes 0026 back out, after UNDO_0027, so a test can re-run an earlier migration. */
export const UNDO_0026 = `
  ALTER TABLE prism.request_bodies
    DROP CONSTRAINT request_bodies_workspace_fkey, DROP COLUMN workspace_id;
  DELETE FROM prism.capture_settings WHERE workspace_id <> 'ws_default';
  ALTER TABLE prism.capture_settings
    DROP CONSTRAINT capture_settings_pkey, DROP COLUMN workspace_id,
    ADD COLUMN singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton);
  DELETE FROM prism.pgmigrations WHERE name = '0026_capture_per_workspace';
`;
