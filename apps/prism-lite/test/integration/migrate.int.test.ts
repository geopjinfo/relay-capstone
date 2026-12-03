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

const MIGRATIONS = ['0001_prism', '0002_cache', '0003_retention', '0004_database_role'];
const DEMO = 'pk_demo_' + 'a'.repeat(32);

describe('prism migrate', () => {
  it("REQ-127: applies into the prism schema and leaves Relay's migrations table alone", async () => {
    const relayBefore = await db.pool.query<{ name: string }>(
      'SELECT name FROM public.pgmigrations ORDER BY id',
    );
    const applied = await migratePrism({ databaseUrl: db.url });
    expect(applied).toEqual(MIGRATIONS);
    const relayAfter = await db.pool.query<{ name: string }>(
      'SELECT name FROM public.pgmigrations ORDER BY id',
    );
    expect(relayAfter.rows).toEqual(relayBefore.rows);
    const prism = await db.pool.query<{ name: string }>('SELECT name FROM prism.pgmigrations');
    expect(prism.rows.map((r) => r.name)).toEqual(MIGRATIONS);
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

  it('REQ-597: the Prism role owns its schema and has no Relay table grants', async () => {
    const ownership = await db.pool.query(`
      SELECT nspname AS schema FROM pg_namespace
      WHERE nspowner = 'prism_gateway'::regrole ORDER BY nspname
    `);
    expect(ownership.rows).toEqual([{ schema: 'prism' }]);
    const grants = await db.pool.query(`
      SELECT table_name FROM information_schema.role_table_grants
      WHERE grantee = 'prism_gateway' AND table_schema = 'public'
    `);
    expect(grants.rows).toEqual([]);
    const definition = await db.pool.query(`
      SELECT proowner::regrole::text AS owner FROM pg_proc
      WHERE oid = 'prism.purge_retention_batch(integer,integer)'::regprocedure
    `);
    expect(definition.rows).toEqual([{ owner: 'prism_gateway' }]);
  });

  it('REQ-597: a managed migrator can use a precreated role and reports missing ownership authority', async () => {
    const managed = await createTestDatabase();
    const migrator = `${managed.name}_migrator`;
    await db.pool.query(`CREATE ROLE ${migrator} NOLOGIN NOCREATEROLE`);
    try {
      await managed.pool.query(`GRANT CREATE ON DATABASE ${managed.name} TO ${migrator}`);
      const url = new URL(managed.url);
      url.searchParams.set('options', `-c role=${migrator}`);
      const messages: string[] = [];
      expect(
        await migratePrism({ databaseUrl: url.toString(), log: (m) => messages.push(m) }),
      ).toEqual(MIGRATIONS);
      expect(messages).toContainEqual(expect.stringContaining('could not assign the Prism schema'));
      await db.pool.query(`GRANT prism_gateway TO ${migrator}`);
      await managed.pool.query('DROP SCHEMA prism CASCADE');
      expect(await migratePrism({ databaseUrl: url.toString() })).toEqual(MIGRATIONS);
      expect(
        (
          await managed.pool.query(
            "SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'prism'",
          )
        ).rows,
      ).toEqual([{ owner: 'prism_gateway' }]);
    } finally {
      await managed.drop();
      await db.pool.query(`DROP ROLE ${migrator}`);
    }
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
