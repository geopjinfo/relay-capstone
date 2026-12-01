import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { readDataset } from './data/dataset-files.js';
import { seedDataset, type SeedCounts } from './repositories/seed-repository.js';

/** TrustDesk's own SQL files; same depth from src and dist. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export interface MigrateOptions {
  readonly databaseUrl: string;
  /** A dataset folder in the brief's layout; the bundled one when absent. */
  readonly dataDir?: string;
  readonly log?: (message: string) => void;
}

export interface MigrateResult {
  readonly applied: readonly string[];
  readonly seeded: SeedCounts;
}

/**
 * Applies TrustDesk's migrations, tracked in trustdesk.pgmigrations so Relay's own table never
 * sees them, then loads the dataset. The dataset is checked before anything is written.
 */
export async function migrateTrustdesk(options: MigrateOptions): Promise<MigrateResult> {
  const dataset = await readDataset(options.dataDir);
  const applied = await runner({
    databaseUrl: options.databaseUrl,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    schema: 'trustdesk',
    createSchema: true,
    migrationsSchema: 'trustdesk',
    createMigrationsSchema: true,
    migrationsTable: 'pgmigrations',
    checkOrder: true,
    advisoryLockMode: 'wait',
    log: options.log ?? (() => undefined),
  });
  const pool = new pg.Pool({ connectionString: options.databaseUrl, max: 1 });
  try {
    const source = options.dataDir === undefined ? 'bundled' : resolve(options.dataDir);
    const seeded = await seedDataset(pool, dataset, source);
    return { applied: applied.map((m) => m.name), seeded };
  } finally {
    await pool.end();
  }
}
