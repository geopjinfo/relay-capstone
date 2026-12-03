import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { hashKey } from '../../src/domain/keys.js';
import { DEMO_KEY_ID, migratePrism } from '../../src/migrate.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const DEMO = 'pk_demo_' + 'a'.repeat(32);

describe('prism migrate', () => {
  it("REQ-127: applies into the prism schema and leaves Relay's migrations table alone", async () => {
    const relayBefore = await db.pool.query<{ name: string }>(
      'SELECT name FROM public.pgmigrations ORDER BY id',
    );
    const applied = await migratePrism({ databaseUrl: db.url });
    expect(applied).toEqual(['0001_prism', '0002_cache']);
    const relayAfter = await db.pool.query<{ name: string }>(
      'SELECT name FROM public.pgmigrations ORDER BY id',
    );
    expect(relayAfter.rows).toEqual(relayBefore.rows);
    const prism = await db.pool.query<{ name: string }>('SELECT name FROM prism.pgmigrations');
    expect(prism.rows.map((r) => r.name)).toEqual(['0001_prism', '0002_cache']);
    const tables = await db.pool.query<{ t: string }>(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'prism' ORDER BY 1",
    );
    expect(tables.rows.map((r) => r.t)).toEqual([
      'cache',
      'keys',
      'pgmigrations',
      'rate',
      'requests',
      'reservations',
      'usage',
    ]);
  }, 60_000);

  it('REQ-122: seeds the demo key by hash, again idempotently, and a rerun applies nothing', async () => {
    const demoKey = { key: DEMO, rpmLimit: 60, monthlyBudgetMicros: 5_000_000n };
    expect(await migratePrism({ databaseUrl: db.url, demoKey })).toEqual([]);
    await migratePrism({ databaseUrl: db.url, demoKey: { ...demoKey, rpmLimit: 5 } });
    const found = await createKeyRepository(db.pool).findByHash(hashKey(DEMO));
    expect(found).toEqual({
      id: DEMO_KEY_ID,
      enabled: true,
      allowedModels: ['fast', 'smart'],
      rpmLimit: 5,
      monthlyBudgetMicros: 5_000_000n,
    });
    const raw = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM prism.keys WHERE key_hash = $1',
      [DEMO],
    );
    expect(raw.rows[0]?.n).toBe(0);
  }, 60_000);
});
