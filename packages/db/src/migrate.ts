import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { reindexAfterLibcChange } from './collation.js';

/** Plain SQL files, applied in name order; resolves the same from src and dist. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export interface MigrateOptions {
  readonly databaseUrl: string;
  readonly log?: (message: string) => void;
  /** Apply at most this many pending migrations; tests of one migration's upgrade path use it. */
  readonly count?: number;
}

/** Applies pending migrations and returns their names. Never called at app boot (D-060). */
export async function migrate(options: MigrateOptions): Promise<readonly string[]> {
  const log = options.log ?? (() => undefined);
  const client = new pg.Client({ connectionString: options.databaseUrl });
  // A migration that skips work says so in a notice (0096 without pgvector); show it.
  client.on('notice', (n) => {
    if (n.message !== undefined) log(n.message);
  });
  await client.connect();
  try {
    // A volume made by the old Alpine image keeps musl-ordered text indexes; fix them before any
    // migration reads through one.
    await reindexAfterLibcChange(client, log);
    const applied = await runner({
      dbClient: client,
      dir: MIGRATIONS_DIR,
      direction: 'up',
      migrationsTable: 'pgmigrations',
      checkOrder: true,
      // Two migrate runs at once queue on the advisory lock instead of failing.
      advisoryLockMode: 'wait',
      ...(options.count === undefined ? {} : { count: options.count }),
      log,
    });
    return applied.map((m) => m.name);
  } finally {
    await client.end();
  }
}
