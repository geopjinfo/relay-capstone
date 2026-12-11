import { UNDO_0022, UNDO_0026, UNDO_0027, UNDO_0028 } from '../support/prism-db.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPurgeRepository } from '@relay/db';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { hashKey, RELAY_KEY_POLICY, type KeyPolicy } from '../../src/domain/keys.js';
import {
  BYOK_KEY_ID,
  DEMO_KEY_ID,
  migratePrism,
  MIGRATIONS_DIR,
  MissingPrebuildError,
  REQUEST_SEARCH_INDEXES,
} from '../../src/migrate.js';
import { BYOK_ONLY } from '../../src/services/byok-targets.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { whereOfRequestSearch } from '../../src/repositories/request-repository.js';
import type { RequestSearch } from '../../src/domain/ports.js';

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
  '0007_validate_retention',
  '0008_request_search',
  '0009_prompt_capture',
  '0010_key_origin',
  '0011_pack_data',
  '0012_request_reconcile',
  '0013_provider_connections',
  '0014_request_workspaces',
  '0015_backfill_request_workspaces',
  '0016_index_request_workspaces',
  '0017_provider_keys',
  '0018_workspace_routes',
  '0019_run_keys',
  '0020_request_replayed',
  '0021_replay_route_version',
  '0022_external_keys',
  '0023_semantic_cache',
  '0024_route_requirements',
  '0025_route_cache',
  '0026_capture_per_workspace',
  '0027_partial_search_indexes',
  '0028_capture_settings_updated_at',
  '0029_workspace_retention',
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
      'capture_settings',
      'keys',
      'model_prices',
      'pgmigrations',
      'provider_connections',
      'provider_credentials',
      'rate',
      'request_bodies',
      'requests',
      'reservations',
      'routes',
      'semantic_cache',
      'usage',
      'workspace_routes',
    ]);
  }, 60_000);

  it('REQ-596: installs the retention index alongside the admission rate index', async () => {
    const indexes = await db.pool.query(`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'prism' AND tablename = 'rate'
      ORDER BY indexname
    `);
    expect(indexes.rows).toEqual([{ indexname: 'rate_pkey' }, { indexname: 'rate_retention' }]);
  });

  it('REQ-419: indexes the request log by step key and trace id for search, only rows that have one', async () => {
    const indexes = await db.pool.query<{ indexdef: string }>(`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'prism' AND indexname LIKE ANY (ARRAY['requests\\_step\\_key%', 'requests\\_trace%'])
      ORDER BY indexname
    `);
    expect(indexes.rows.map((r) => r.indexdef)).toEqual(
      REQUEST_SEARCH_INDEXES.partial.map((index) => index.definition),
    );
  });

  it.each<readonly [string, RequestSearch, string]>([
    ['a step key', { runId: 'run_1', stepSeq: 2, limit: 10 }, 'requests_step_key_partial'],
    ['a run prefix', { runId: 'run_1', limit: 10 }, 'requests_step_key_partial'],
    ['a trace id', { traceId: 'trace-1', limit: 10 }, 'requests_trace_partial'],
  ])('REQ-419: the partial index still serves a search by %s', async (_name, search, index) => {
    const client = await db.pool.connect();
    try {
      // The test table is tiny; this makes the planner show which index can serve the filter.
      await client.query('SET enable_seqscan = off');
      const { sql, args } = whereOfRequestSearch(search);
      const plan = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM prism.requests ${sql}`,
        args,
      );
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(index);
    } finally {
      await client.query('RESET enable_seqscan');
      client.release();
    }
  });

  it('REQ-419: 0008 refuses a prebuilt search index with another definition', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0008_request_search';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP TABLE prism.request_bodies, prism.capture_settings, prism.model_prices, prism.routes;
        ALTER TABLE prism.keys DROP COLUMN origin, DROP COLUMN max_retries,
          DROP COLUMN semantic_cache, DROP COLUMN stream;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        DROP INDEX prism.requests_step_key;
        CREATE INDEX requests_step_key ON prism.requests (idempotency_key);
      `);
      await expect(migratePrism({ databaseUrl: upgrade.url })).rejects.toThrow(/requests_step_key/);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-411: upgrades 0013 request history with the current key workspace without assigning legacy rows', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0014_request_workspaces';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        ALTER TABLE prism.requests DROP COLUMN workspace_id;
        ALTER TABLE prism.provider_credentials
          DROP COLUMN connection_id, DROP COLUMN key_last_four, DROP COLUMN key_fingerprint,
          DROP COLUMN created_at, DROP COLUMN revoked_at, DROP COLUMN last_error,
          DROP COLUMN last_error_at;
      `);
      const keys = createKeyRepository(upgrade.pool);
      await keys.upsert({
        id: 'scoped',
        keyHash: hashKey('scoped-key'),
        workspaceId: 'ws_a',
        allowedModels: ['fast'],
        rpmLimit: 1,
        monthlyBudgetMicros: 1n,
      });
      await upgrade.pool.query(`
        INSERT INTO prism.requests (id, key_id, status, latency_ms)
        VALUES ('scoped-history', 'scoped', 200, 1), ('legacy-history', NULL, 200, 1)
      `);
      expect(await migratePrism({ databaseUrl: upgrade.url })).toEqual(MIGRATIONS.slice(13));
      await upgrade.pool.query("UPDATE prism.keys SET workspace_id = 'ws_b' WHERE id = 'scoped'");
      const result = await upgrade.pool.query(
        'SELECT id, workspace_id FROM prism.requests ORDER BY id',
      );
      expect(result.rows).toEqual([
        { id: 'legacy-history', workspace_id: null },
        { id: 'scoped-history', workspace_id: 'ws_a' },
      ]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-411: commits the workspace column before backfill and accepts only a valid concurrent index', async () => {
    const upgrade = await createTestDatabase();
    const next = () =>
      runner({
        databaseUrl: upgrade.url,
        dir: MIGRATIONS_DIR,
        schema: 'prism',
        migrationsSchema: 'prism',
        migrationsTable: 'pgmigrations',
        direction: 'up',
        count: 1,
        singleTransaction: false,
        log: () => undefined,
      });
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0014_request_workspaces';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        ALTER TABLE prism.requests DROP COLUMN workspace_id;
      `);
      await createKeyRepository(upgrade.pool).upsert({
        id: 'scoped',
        keyHash: hashKey('scoped-key'),
        workspaceId: 'ws_a',
        allowedModels: ['fast'],
        rpmLimit: 1,
        monthlyBudgetMicros: 1n,
      });
      await upgrade.pool.query(`
        INSERT INTO prism.requests (id, key_id, status, latency_ms) VALUES ('history', 'scoped', 200, 1)
      `);
      expect((await next()).map(({ name }) => name)).toEqual([MIGRATIONS[13]]);
      const history = () => upgrade.pool.query('SELECT workspace_id FROM prism.requests');
      expect((await history()).rows).toEqual([{ workspace_id: null }]);
      expect((await next()).map(({ name }) => name)).toEqual([MIGRATIONS[14]]);
      expect((await history()).rows).toEqual([{ workspace_id: 'ws_a' }]);
      await upgrade.pool.query(
        'CREATE INDEX CONCURRENTLY requests_workspace_created ON prism.requests (id)',
      );
      await expect(next()).rejects.toThrow(/requests_workspace_created/);
      await upgrade.pool.query('DROP INDEX CONCURRENTLY prism.requests_workspace_created');
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_workspace_created ON prism.requests
          ((coalesce(workspace_id, 'ws_default')), created_at DESC, id DESC)
      `);
      const writer = await upgrade.pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('LOCK prism.requests IN ROW EXCLUSIVE MODE');
        expect((await next()).map(({ name }) => name)).toEqual([MIGRATIONS[15]]);
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-529: rows logged before 0012 read NULL in the new columns, and the checks refuse bad values', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0012_request_reconcile';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        ALTER TABLE prism.requests DROP COLUMN workspace_id, DROP COLUMN cache, DROP COLUMN route_reason,
          DROP COLUMN attempts, DROP COLUMN charged_micros, DROP COLUMN charge_status;
        INSERT INTO prism.requests (id, status, latency_ms) VALUES ('before-0012', 200, 1);
      `);
      expect(await migratePrism({ databaseUrl: upgrade.url })).toEqual(MIGRATIONS.slice(11));
      const old = await upgrade.pool.query(
        `SELECT cache, route_reason, attempts, charged_micros, charge_status
         FROM prism.requests WHERE id = 'before-0012'`,
      );
      expect(old.rows).toEqual([
        {
          cache: null,
          route_reason: null,
          attempts: null,
          charged_micros: null,
          charge_status: null,
        },
      ]);
      const bad: readonly (readonly [string, string])[] = [
        ['cache', "'foo'"],
        ['route_reason', "repeat('x', 201)"],
        ['attempts', '-1'],
        ['charged_micros', '-1'],
        ['charge_status', "'paid'"],
      ];
      for (const [column, value] of bad) {
        await expect(
          upgrade.pool.query(
            `INSERT INTO prism.requests (id, status, latency_ms, ${column}) VALUES ('bad-${column}', 200, 1, ${value})`,
          ),
          column,
        ).rejects.toThrow(/violates check constraint/);
      }
      // Half-built by hand: the guard skips the ALTER, and the check refuses to go on.
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0012_request_reconcile';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        ALTER TABLE prism.requests DROP COLUMN workspace_id, DROP COLUMN cache;
      `);
      await expect(migratePrism({ databaseUrl: upgrade.url })).rejects.toThrow(
        /only part of 0012_request_reconcile/,
      );
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-596: commits the constraint replacement before checking prebuilt retention indexes', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0003_retention';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP TABLE prism.request_bodies, prism.capture_settings, prism.model_prices, prism.routes;
        ALTER TABLE prism.keys DROP COLUMN origin, DROP COLUMN max_retries,
          DROP COLUMN semantic_cache, DROP COLUMN stream;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        ALTER TABLE prism.reservations
          DROP CONSTRAINT reservations_status_check,
          ADD CONSTRAINT reservations_status_check CHECK (status IN ('held', 'settled', 'expired'));
        DROP INDEX prism.reservations_retention, prism.requests_retention;
        ALTER TABLE prism.requests DROP COLUMN workspace_id;
        CREATE INDEX requests_retention ON prism.requests (id);
      `);
      await expect(migratePrism({ databaseUrl: upgrade.url })).rejects.toThrow(
        /requests_retention/,
      );
      const constraint = () =>
        upgrade.pool.query(`
          SELECT convalidated FROM pg_constraint
          WHERE conrelid = 'prism.reservations'::regclass AND conname = 'reservations_status_check'
        `);
      expect((await constraint()).rows).toEqual([{ convalidated: false }]);
      await upgrade.pool.query('DROP INDEX prism.requests_retention');
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY reservations_retention
          ON prism.reservations ((coalesce(settled_at, created_at)), id)
          WHERE status IN ('settled', 'released', 'expired')
      `);
      await upgrade.pool.query(
        'CREATE INDEX CONCURRENTLY requests_retention ON prism.requests (created_at, id)',
      );
      // 0008's search indexes and 0012's log columns survive from the first run, so neither
      // takes a lock on the log here.
      // Hold the locks used by live writes while validation accepts the prebuilds.
      const writer = await upgrade.pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('LOCK prism.reservations, prism.requests IN ROW EXCLUSIVE MODE');
        const reapplied = await runner({
          databaseUrl: upgrade.url,
          dir: MIGRATIONS_DIR,
          schema: 'prism',
          migrationsSchema: 'prism',
          migrationsTable: 'pgmigrations',
          direction: 'up',
          count: 7,
          singleTransaction: false,
        });
        expect(reapplied.map((migration) => migration.name)).toEqual(MIGRATIONS.slice(6, 13));
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
      // 0014 adds a column, which needs an exclusive table lock.
      expect(await migratePrism({ databaseUrl: upgrade.url })).toEqual(MIGRATIONS.slice(13));
      expect((await constraint()).rows).toEqual([{ convalidated: true }]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-596, REQ-597: the migration owner controls the purge routines and their dependencies', async () => {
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
    // REQ-596: the per-workspace overload has the same owner and only the purge login runs it.
    const scoped = await db.pool.query(`
      SELECT proowner = current_user::regrole AS trusted, prosecdef AS definer,
             has_function_privilege('relay_purge', oid, 'EXECUTE') AS purge_can_execute,
             has_function_privilege('prism_gateway', oid, 'EXECUTE') AS gateway_can_execute
      FROM pg_proc
      WHERE oid = 'prism.purge_retention_batch(text,integer,integer)'::regprocedure
    `);
    expect(scoped.rows).toEqual([
      { trusted: true, definer: true, purge_can_execute: true, gateway_can_execute: false },
    ]);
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
    const purgePool = new pg.Pool({ connectionString: url.toString() });
    // DROP DATABASE WITH (FORCE) at teardown ends idle clients with 57P01; don't let it surface.
    purgePool.on('error', () => undefined);
    const purgeDb = createDb(purgePool);
    try {
      await migratePrism({ databaseUrl: legacy.url });
      await legacy.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0005_retention_owner';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP TABLE prism.request_bodies, prism.capture_settings, prism.model_prices, prism.routes;
        ALTER TABLE prism.keys DROP COLUMN origin, DROP COLUMN max_retries,
          DROP COLUMN semantic_cache, DROP COLUMN stream;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        ALTER TABLE prism.requests DROP COLUMN workspace_id;
        ALTER SCHEMA prism OWNER TO prism_gateway;
        ALTER FUNCTION prism.purge_retention_batch(integer, integer) OWNER TO prism_gateway;
        INSERT INTO prism.requests (id, status, latency_ms, created_at)
        VALUES ('old', 200, 0, now() - interval '31 days');
      `);
      const purge = createPurgeRepository(purgeDb);
      expect(await purge.purgePrismBatch(30, 1)).toBe(false);
      expect(await migratePrism({ databaseUrl: legacy.url })).toEqual(MIGRATIONS.slice(4));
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

  it.each([
    ['reservations', 'prism_gateway'],
    ['requests', 'PUBLIC'],
    ['rate', 'prism_gateway'],
  ])(
    'REQ-597: rejects TRIGGER on prism.%s granted to %s before enabling purge',
    async (table, grantee) => {
      const upgrade = await createTestDatabase();
      try {
        await migratePrism({ databaseUrl: upgrade.url });
        await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0005_retention_owner';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP TABLE prism.request_bodies, prism.capture_settings, prism.model_prices, prism.routes;
        ALTER TABLE prism.keys DROP COLUMN origin, DROP COLUMN max_retries,
          DROP COLUMN semantic_cache, DROP COLUMN stream;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        DROP FUNCTION prism.purge_retention_batch(integer, integer);
        GRANT TRIGGER ON prism.${table} TO ${grantee};
      `);
        await expect(migratePrism({ databaseUrl: upgrade.url })).rejects.toThrow(/TRIGGER/);
        const result = await upgrade.pool.query(
          "SELECT to_regprocedure('prism.purge_retention_batch(integer, integer)') AS purge",
        );
        expect(result.rows).toEqual([{ purge: null }]);
      } finally {
        await upgrade.drop();
      }
    },
    60_000,
  );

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
      policy: RELAY_KEY_POLICY,
    });
    const raw = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM prism.keys WHERE key_hash = $1',
      [DEMO],
    );
    expect(raw.rows[0]?.n).toBe(0);
  }, 60_000);

  it('REQ-653: seeds the byok key by hash with no alias it could call', async () => {
    const key = 'pk_byok_' + 'b'.repeat(32);
    await migratePrism({
      databaseUrl: db.url,
      byokKey: { key, rpmLimit: 30, monthlyBudgetMicros: 1_000_000_000n },
    });
    const found = await createKeyRepository(db.pool).findByHash(hashKey(key));
    expect(found).toEqual({
      id: BYOK_KEY_ID,
      enabled: true,
      allowedModels: [BYOK_ONLY],
      rpmLimit: 30,
      monthlyBudgetMicros: 1_000_000_000n,
      policy: RELAY_KEY_POLICY,
    });
  }, 60_000);
});

describe('key origins', () => {
  const insert = (id: string, cols: string, values: string) =>
    db.pool.query(
      `INSERT INTO prism.keys (id, key_hash, allowed_models, rpm_limit, monthly_budget_micros${cols})
       VALUES ($1, $2, '{fast}', 1, 0${values})`,
      [id, hashKey(id)],
    );

  it('REQ-520: a key with no origin is a relay key: one pass, no semantic cache, no stream', async () => {
    await insert('origin-default', '', '');
    const found = await createKeyRepository(db.pool).findByHash(hashKey('origin-default'));
    expect(found?.policy).toEqual(RELAY_KEY_POLICY);
  });

  it.each([
    ['retries', ', max_retries', ', 1'],
    ['the semantic cache', ', semantic_cache', ', true'],
    ['streaming', ', stream', ', true'],
  ])('REQ-520: the database refuses a relay key with %s', async (_name, cols, values) => {
    const id = `relay-${cols.slice(2)}`;
    await expect(insert(id, `, origin${cols}`, `, 'relay'${values}`)).rejects.toMatchObject({
      code: '23514',
      constraint: 'keys_relay_one_pass',
    });
    // No path around it: an update is held to the same rule.
    await insert(`${id}-ok`, '', '');
    await expect(
      db.pool.query(`UPDATE prism.keys SET ${cols.slice(2)} = ${values.slice(2)} WHERE id = $1`, [
        `${id}-ok`,
      ]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'keys_relay_one_pass' });
  });

  it('REQ-520: refuses an unknown origin and more than 5 retries', async () => {
    await expect(insert('origin-other', ', origin', ", 'other'")).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      insert('showcase-many', ', origin, max_retries', ", 'showcase', 6"),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-520: a showcase key keeps its retries, semantic cache and stream through the repository', async () => {
    const keys = createKeyRepository(db.pool);
    const policy: KeyPolicy = {
      origin: 'showcase',
      maxRetries: 3,
      semanticCache: true,
      stream: true,
    };
    const base = {
      id: 'showcase-1',
      keyHash: hashKey('showcase-1'),
      allowedModels: ['fast'],
      rpmLimit: 10,
      monthlyBudgetMicros: 100n,
    };
    await keys.upsert({ ...base, policy });
    expect((await keys.findByHash(base.keyHash))?.policy).toEqual(policy);
    // An upsert with no policy puts the key back on Relay's rules, never half of each.
    await keys.upsert(base);
    expect((await keys.findByHash(base.keyHash))?.policy).toEqual(RELAY_KEY_POLICY);
  });
});

describe('prism migrate 0026', () => {
  it('REQ-424: the single capture row becomes the default workspace row, keeping its switch, and stored bodies become its bodies', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
        UPDATE prism.capture_settings SET enabled = true, retention_days = 30;
        INSERT INTO prism.request_bodies (request_id, messages, answer)
          VALUES ('before-0026', '[]', 'kept');
      `);
      expect(await migratePrism({ databaseUrl: upgrade.url })).toEqual(MIGRATIONS.slice(25));
      const settings = await upgrade.pool.query(
        'SELECT workspace_id, enabled, retention_days FROM prism.capture_settings',
      );
      expect(settings.rows).toEqual([
        { workspace_id: 'ws_default', enabled: true, retention_days: 30 },
      ]);
      const bodies = await upgrade.pool.query(
        'SELECT request_id, workspace_id, answer FROM prism.request_bodies',
      );
      expect(bodies.rows).toEqual([
        { request_id: 'before-0026', workspace_id: 'ws_default', answer: 'kept' },
      ]);
      // A new body must name its workspace; the old default is gone.
      await expect(
        upgrade.pool.query(
          `INSERT INTO prism.request_bodies (request_id, messages) VALUES ('no-ws', '[]')`,
        ),
      ).rejects.toThrow(/null value/);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-424: a settings row deleted by hand comes back off, so stored bodies still have their row', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
        DELETE FROM prism.capture_settings;
        INSERT INTO prism.request_bodies (request_id, messages) VALUES ('orphaned', '[]');
      `);
      expect(await migratePrism({ databaseUrl: upgrade.url })).toEqual(MIGRATIONS.slice(25));
      const settings = await upgrade.pool.query(
        'SELECT workspace_id, enabled, retention_days FROM prism.capture_settings',
      );
      expect(settings.rows).toEqual([
        { workspace_id: 'ws_default', enabled: false, retention_days: 7 },
      ]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);
});

const SEARCH_INDEXES = `
  SELECT indexname, indexdef FROM pg_indexes
  WHERE schemaname = 'prism' AND indexname LIKE ANY (ARRAY['requests\\_step\\_key%', 'requests\\_trace%'])
  ORDER BY indexname`;

describe('prism migrate 0027', () => {
  it('REQ-419: takes valid concurrent prebuilds while gateway writes hold the log', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`${UNDO_0028}\n${UNDO_0027}`);
      // The RUNBOOK order: build the partial indexes, then drop the full ones, each concurrently.
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_step_key_partial ON prism.requests
          (idempotency_key text_pattern_ops) WHERE idempotency_key IS NOT NULL`);
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_trace_partial ON prism.requests (trace_id)
          WHERE trace_id IS NOT NULL`);
      await upgrade.pool.query('DROP INDEX CONCURRENTLY prism.requests_step_key');
      await upgrade.pool.query('DROP INDEX CONCURRENTLY prism.requests_trace');
      const writer = await upgrade.pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('LOCK prism.requests IN ROW EXCLUSIVE MODE');
        expect(await migratePrism({ databaseUrl: upgrade.url })).toEqual(MIGRATIONS.slice(26));
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
      const indexes = await upgrade.pool.query<{ indexname: string }>(SEARCH_INDEXES);
      expect(indexes.rows.map((r) => r.indexname)).toEqual([
        'requests_step_key_partial',
        'requests_trace_partial',
      ]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-419: refuses an invalid prebuilt partial index and keeps the full ones', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`${UNDO_0028}\n${UNDO_0027}`);
      await upgrade.pool.query(`
        CREATE INDEX requests_trace_partial ON prism.requests (trace_id)
          WHERE trace_id IS NOT NULL`);
      await upgrade.pool.query(`
        UPDATE pg_index SET indisvalid = false
        WHERE indexrelid = 'prism.requests_trace_partial'::regclass`);
      await expect(migratePrism({ databaseUrl: upgrade.url })).rejects.toThrow(
        /requests_trace_partial/,
      );
      const indexes = await upgrade.pool.query<{ indexname: string }>(SEARCH_INDEXES);
      expect(indexes.rows.map((r) => r.indexname)).toEqual([
        'requests_step_key',
        'requests_trace',
        'requests_trace_partial',
      ]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);
});

describe('prism migrate pre-check under production', () => {
  it('REQ-419: returns nothing when every migration was already applied', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      expect(await migratePrism({ databaseUrl: upgrade.url, profile: 'production' })).toEqual([]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-419: refuses to start 0008 on an existing request log without its prebuilt indexes', async () => {
    const upgrade = await createTestDatabase();
    try {
      // A new install has no log yet, so there is nothing to prebuild.
      expect(await migratePrism({ databaseUrl: upgrade.url, profile: 'production' })).toEqual(
        MIGRATIONS,
      );
      await upgrade.pool.query(`
${UNDO_0028}
${UNDO_0027}
${UNDO_0026}
${UNDO_0022}
        DELETE FROM prism.pgmigrations WHERE name >= '0008_request_search';
        ALTER TABLE prism.requests DROP COLUMN replayed;
        ALTER TABLE prism.cache DROP COLUMN route_version;
        DROP TABLE prism.semantic_cache;
        DROP TABLE prism.request_bodies, prism.capture_settings, prism.model_prices, prism.routes;
        ALTER TABLE prism.keys DROP COLUMN origin, DROP COLUMN max_retries,
          DROP COLUMN semantic_cache, DROP COLUMN stream;
        DROP FUNCTION prism.set_run_key(text, text, integer, bigint);
        DROP TABLE prism.workspace_routes;
        DROP TABLE prism.provider_connections, prism.provider_credentials;
        ALTER TABLE prism.keys DROP COLUMN workspace_id;
        ALTER TABLE prism.requests DROP COLUMN workspace_id;
        DROP INDEX prism.requests_trace;
      `);
      const refused = migratePrism({ databaseUrl: upgrade.url, profile: 'production' });
      await expect(refused).rejects.toThrow(MissingPrebuildError);
      await expect(refused).rejects.toThrow(/0008_request_search.*requests_trace/);
      const last = await upgrade.pool.query('SELECT max(name) AS name FROM prism.pgmigrations');
      expect(last.rows).toEqual([{ name: '0007_validate_retention' }]);
      await upgrade.pool.query(
        'CREATE INDEX CONCURRENTLY requests_trace ON prism.requests (trace_id)',
      );
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_step_key_partial ON prism.requests
          (idempotency_key text_pattern_ops) WHERE idempotency_key IS NOT NULL`);
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_trace_partial ON prism.requests (trace_id)
          WHERE trace_id IS NOT NULL`);
      expect(await migratePrism({ databaseUrl: upgrade.url, profile: 'production' })).toEqual(
        MIGRATIONS.slice(7),
      );
    } finally {
      await upgrade.drop();
    }
  }, 60_000);

  it('REQ-419: refuses to start 0027 without prebuilt partial indexes, then accepts them', async () => {
    const upgrade = await createTestDatabase();
    try {
      await migratePrism({ databaseUrl: upgrade.url });
      await upgrade.pool.query(`${UNDO_0028}\n${UNDO_0027}`);
      const refused = migratePrism({ databaseUrl: upgrade.url, profile: 'production' });
      await expect(refused).rejects.toThrow(MissingPrebuildError);
      await expect(refused).rejects.toThrow(
        /0027_partial_search_indexes.*requests_step_key_partial.*requests_trace_partial/,
      );
      const last = await upgrade.pool.query('SELECT max(name) AS name FROM prism.pgmigrations');
      expect(last.rows).toEqual([{ name: '0026_capture_per_workspace' }]);
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_step_key_partial ON prism.requests
          (idempotency_key text_pattern_ops) WHERE idempotency_key IS NOT NULL`);
      await upgrade.pool.query(`
        CREATE INDEX CONCURRENTLY requests_trace_partial ON prism.requests (trace_id)
          WHERE trace_id IS NOT NULL`);
      expect(await migratePrism({ databaseUrl: upgrade.url, profile: 'production' })).toEqual(
        MIGRATIONS.slice(26),
      );
      const indexes = await upgrade.pool.query<{ indexname: string }>(SEARCH_INDEXES);
      expect(indexes.rows.map((r) => r.indexname)).toEqual([
        'requests_step_key_partial',
        'requests_trace_partial',
      ]);
    } finally {
      await upgrade.drop();
    }
  }, 60_000);
});
