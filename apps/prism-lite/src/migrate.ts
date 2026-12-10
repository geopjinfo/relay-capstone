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
  readonly log?: (message: string) => void;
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
