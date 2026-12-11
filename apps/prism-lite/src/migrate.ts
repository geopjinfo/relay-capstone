import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { hashKey, type KeyPolicy } from './domain/keys.js';
import type { PackData } from './domain/pack-data.js';
import { seedPack, type SeedResult } from './repositories/catalog-repository.js';
import { createKeyRepository } from './repositories/key-repository.js';
import { BYOK_KEY_ID, BYOK_ONLY } from './services/byok-targets.js';

/** Prism-lite's own SQL files; same depth from src and dist. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export const DEMO_KEY_ID = 'demo';
export { BYOK_KEY_ID } from './services/byok-targets.js';

/** What a pack key may use: the showcase features, with the config's retry count (D-1091). */
export function showcasePolicy(pack: PackData): KeyPolicy {
  return { origin: 'showcase', maxRetries: pack.maxRetries, semanticCache: true, stream: true };
}

export interface MigrateResult {
  readonly applied: readonly string[];
  readonly pack?: SeedResult;
}

export interface MigrateOptions {
  readonly databaseUrl: string;
  /** Upserted as key `demo` with both aliases, when given. */
  readonly demoKey?: {
    readonly key: string;
    readonly rpmLimit: number;
    readonly monthlyBudgetMicros: bigint;
  };
  /**
   * Upserted as key `byok` with no aliases, when given (REQ-653): it can only call the byok
   * allowlist, and only with a caller's own provider key.
   */
  readonly byokKey?: {
    readonly key: string;
    readonly rpmLimit: number;
    readonly monthlyBudgetMicros: bigint;
  };
  /** Seeded after the demo key, when given (REQ-521). */
  readonly pack?: PackData;
  /** Under production, a pending migration whose index isn't prebuilt stops the run (D-2678). */
  readonly profile?: 'graded' | 'production';
  readonly log?: (message: string) => void;
}

/** Index definitions that production operators can prebuild concurrently (D-2678). */
export const REQUEST_SEARCH_INDEXES = {
  full: [
    {
      name: 'requests_step_key',
      definition:
        'CREATE INDEX requests_step_key ON prism.requests USING btree (idempotency_key text_pattern_ops)',
    },
    {
      name: 'requests_trace',
      definition: 'CREATE INDEX requests_trace ON prism.requests USING btree (trace_id)',
    },
  ],
  partial: [
    {
      name: 'requests_step_key_partial',
      definition:
        'CREATE INDEX requests_step_key_partial ON prism.requests USING btree (idempotency_key text_pattern_ops) WHERE (idempotency_key IS NOT NULL)',
    },
    {
      name: 'requests_trace_partial',
      definition:
        'CREATE INDEX requests_trace_partial ON prism.requests USING btree (trace_id) WHERE (trace_id IS NOT NULL)',
    },
  ],
} as const;

/**
 * Migrations that build an index on the live request log inside their transaction when it wasn't
 * prebuilt, holding a Share lock that stops every gateway write until the build ends. Applied SQL
 * files can't change, so production refuses before running them instead (D-2678).
 */
const PREBUILT_UNDER_PRODUCTION: readonly {
  readonly migration: string;
  readonly indexes: readonly { readonly name: string; readonly definition: string }[];
}[] = [
  { migration: '0008_request_search', indexes: REQUEST_SEARCH_INDEXES.full },
  { migration: '0027_partial_search_indexes', indexes: REQUEST_SEARCH_INDEXES.partial },
];

export class MissingPrebuildError extends Error {
  constructor(
    readonly migration: string,
    readonly missing: readonly string[],
  ) {
    super(
      `${migration} would build or replace ${missing.join(', ')} on prism.requests under a Share lock; ` +
        'prebuild valid indexes concurrently first (RUNBOOK "Indexes on a large table")',
    );
    this.name = 'MissingPrebuildError';
  }
}

async function checkPrebuilds(client: pg.Client): Promise<void> {
  const state = await client.query<{ live: boolean; tracked: boolean }>(`
    SELECT to_regclass('prism.requests') IS NOT NULL AS live,
           to_regclass('prism.pgmigrations') IS NOT NULL AS tracked`);
  const { live, tracked } = state.rows[0] ?? { live: false, tracked: false };
  // A new install creates the log in this same run, empty, so there is nothing to prebuild.
  if (!live) return;
  for (const { migration, indexes } of PREBUILT_UNDER_PRODUCTION) {
    if (tracked) {
      const done = await client.query('SELECT 1 FROM prism.pgmigrations WHERE name = $1', [
        migration,
      ]);
      if (done.rows.length > 0) continue;
    }
    const missing = await client.query<{ name: string }>(
      `SELECT expected.name
       FROM unnest($1::text[], $2::text[]) AS expected(name, definition)
       LEFT JOIN pg_index i ON i.indexrelid = to_regclass('prism.' || expected.name)
       WHERE i.indisvalid IS DISTINCT FROM true
          OR pg_get_indexdef(i.indexrelid) IS DISTINCT FROM expected.definition`,
      [indexes.map((index) => index.name), indexes.map((index) => index.definition)],
    );
    if (missing.rows.length > 0)
      throw new MissingPrebuildError(
        migration,
        missing.rows.map((r) => r.name),
      );
  }
}

/**
 * Applies Prism-lite's migrations, tracked in prism.pgmigrations so Relay's own table never
 * sees them (D-235), then seeds the demo key and the pack. Returns the names applied.
 */
export async function migratePrism(options: MigrateOptions): Promise<readonly string[]> {
  return (await migrateAndSeed(options)).applied;
}

export async function migrateAndSeed(options: MigrateOptions): Promise<MigrateResult> {
  const client = new pg.Client({ connectionString: options.databaseUrl });
  // PostgreSQL sends role provisioning warnings as notices on the migration connection.
  client.on('notice', (notice) => {
    if (notice.severity === 'WARNING' && notice.message !== undefined)
      options.log?.(notice.message);
  });
  let applied: Awaited<ReturnType<typeof runner>>;
  try {
    await client.connect();
    if (options.profile === 'production') await checkPrebuilds(client);
    applied = await runner({
      dbClient: client,
      dir: MIGRATIONS_DIR,
      direction: 'up',
      schema: 'prism',
      createSchema: true,
      migrationsSchema: 'prism',
      createMigrationsSchema: true,
      migrationsTable: 'pgmigrations',
      checkOrder: true,
      advisoryLockMode: 'wait',
      // Commit the reservation constraint replacement before validation or index builds.
      singleTransaction: false,
      log: options.log ?? (() => undefined),
    });
  } finally {
    await client.end();
  }
  const names = applied.map((m) => m.name);
  if (options.demoKey === undefined && options.byokKey === undefined && options.pack === undefined)
    return { applied: names };
  const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 1 });
  try {
    if (options.demoKey !== undefined) {
      await createKeyRepository(pool).upsert({
        id: DEMO_KEY_ID,
        keyHash: hashKey(options.demoKey.key),
        allowedModels: ['fast', 'smart'],
        rpmLimit: options.demoKey.rpmLimit,
        monthlyBudgetMicros: options.demoKey.monthlyBudgetMicros,
      });
    }
    if (options.byokKey !== undefined) {
      await createKeyRepository(pool).upsert({
        id: BYOK_KEY_ID,
        keyHash: hashKey(options.byokKey.key),
        allowedModels: [BYOK_ONLY],
        rpmLimit: options.byokKey.rpmLimit,
        monthlyBudgetMicros: options.byokKey.monthlyBudgetMicros,
      });
    }
    if (options.pack === undefined) return { applied: names };
    const pack = await seedPack(pool, options.pack, showcasePolicy(options.pack));
    return { applied: names, pack };
  } finally {
    await pool.end();
  }
}
