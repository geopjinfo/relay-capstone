import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPurgeRepository } from '@relay/db';
import pg from 'pg';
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

const MIGRATIONS = [
  '0001_prism',
  '0002_cache',
  '0003_retention',
  '0004_database_role',
  '0005_retention_owner',
  '0006_rate_retention',
];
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
    const prism = await db.pool.query<{ name: string }>(
      'SELECT name FROM prism.pgmigrations ORDER BY id',
    );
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

  it('REQ-596: installs the retention index alongside the admission rate index', async () => {
    const indexes = await db.pool.query(`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'prism' AND tablename = 'rate'
      ORDER BY indexname
    `);
    expect(indexes.rows).toEqual([{ indexname: 'rate_pkey' }, { indexname: 'rate_retention' }]);
  });

  it('REQ-597: the migration owner controls the purge routine and its dependencies', async () => {
    const ownership = await db.pool.query(`
      SELECT nspowner = current_user::regrole AS trusted,
             has_schema_privilege('prism_gateway', oid, 'CREATE') AS gateway_can_create
      FROM pg_namespace WHERE nspname = 'prism'
    `);
    expect(ownership.rows).toEqual([{ trusted: true, gateway_can_create: false }]);
    const grants = await db.pool.query(`
      SELECT table_name FROM information_schema.role_table_grants
      WHERE grantee = 'prism_gateway' AND table_schema = 'public'
    `);
    expect(grants.rows).toEqual([]);
    const definition = await db.pool.query(`
      SELECT proowner = current_user::regrole AS trusted,
             has_function_privilege('relay_purge', oid, 'EXECUTE') AS purge_can_execute
      FROM pg_proc
      WHERE oid = 'prism.purge_retention_batch(integer,integer)'::regprocedure
    `);
    expect(definition.rows).toEqual([{ trusted: true, purge_can_execute: true }]);
    const dependencies = await db.pool.query(`
      SELECT relname, has_table_privilege('prism_gateway', oid, 'TRIGGER') AS gateway_can_add_trigger
      FROM pg_class WHERE relnamespace = 'prism'::regnamespace
        AND relname IN ('reservations', 'requests', 'rate')
        AND relowner = current_user::regrole AND relkind = 'r' ORDER BY relname
    `);
    expect(dependencies.rows).toEqual([
      { relname: 'rate', gateway_can_add_trigger: false },
      { relname: 'requests', gateway_can_add_trigger: false },
      { relname: 'reservations', gateway_can_add_trigger: false },
    ]);
  });

  it('REQ-597: an upgrade skips the gateway-owned routine and restores trusted ownership', async () => {
    const legacy = await createTestDatabase();
    const url = new URL(legacy.url);
    url.searchParams.set('options', '-c role=relay_purge');
    const purgeDb = createDb(new pg.Pool({ connectionString: url.toString() }));
    try {
      await migratePrism({ databaseUrl: legacy.url });
      await legacy.pool.query(`
        DELETE FROM prism.pgmigrations WHERE name = '0005_retention_owner' OR name = '0006_rate_retention';
        ALTER SCHEMA prism OWNER TO prism_gateway;
        ALTER FUNCTION prism.purge_retention_batch(integer, integer) OWNER TO prism_gateway;
        INSERT INTO prism.requests (id, status, latency_ms, created_at)
        VALUES ('old', 200, 0, now() - interval '31 days');
      `);
      const purge = createPurgeRepository(purgeDb);
      expect(await purge.purgePrismBatch(30, 1)).toBe(false);
      expect(await migratePrism({ databaseUrl: legacy.url })).toEqual(MIGRATIONS.slice(-2));
      expect(await purge.purgePrismBatch(30, 1)).toBe(true);
      const privileges = await legacy.pool.query(`
        SELECT has_schema_privilege('prism_gateway', 'prism', 'USAGE') AS can_use,
               has_schema_privilege('prism_gateway', 'prism', 'CREATE') AS can_create
      `);
      expect(privileges.rows).toEqual([{ can_use: true, can_create: false }]);
    } finally {
      await purgeDb.destroy();
      await legacy.drop();
    }
  }, 60_000);

  it('REQ-597: a managed migrator uses a precreated role without membership in it', async () => {
    const managed = await createTestDatabase();
    const migrator = `${managed.name}_migrator`;
    await db.pool.query(`CREATE ROLE ${migrator} NOLOGIN NOCREATEROLE`);
    try {
      await managed.pool.query(`GRANT CREATE ON DATABASE ${managed.name} TO ${migrator}`);
      const url = new URL(managed.url);
      url.searchParams.set('options', `-c role=${migrator}`);
      expect(await migratePrism({ databaseUrl: url.toString() })).toEqual(MIGRATIONS);
      expect(
        (
          await managed.pool.query(
            "SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = 'prism'",
          )
        ).rows,
      ).toEqual([{ owner: migrator }]);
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
