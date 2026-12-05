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
