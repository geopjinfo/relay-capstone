import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { hashKey } from './domain/keys.js';
import { createKeyRepository } from './repositories/key-repository.js';

/** Prism-lite's own SQL files; same depth from src and dist. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export const DEMO_KEY_ID = 'demo';

export interface MigrateOptions {
  readonly databaseUrl: string;
  /** Upserted as key `demo` with both aliases, when given. */
  readonly demoKey?: {
    readonly key: string;
    readonly rpmLimit: number;
    readonly monthlyBudgetMicros: bigint;
  };
  readonly log?: (message: string) => void;
}

/**
 * Applies Prism-lite's migrations, tracked in prism.pgmigrations so Relay's own table never
 * sees them (D-235), then seeds the demo key. Returns the names applied.
 */
export async function migratePrism(options: MigrateOptions): Promise<readonly string[]> {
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
  if (options.demoKey !== undefined) {
    const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 1 });
    try {
      await createKeyRepository(pool).upsert({
        id: DEMO_KEY_ID,
        keyHash: hashKey(options.demoKey.key),
        allowedModels: ['fast', 'smart'],
        rpmLimit: options.demoKey.rpmLimit,
        monthlyBudgetMicros: options.demoKey.monthlyBudgetMicros,
      });
    } finally {
      await pool.end();
    }
  }
  return applied.map((m) => m.name);
}
