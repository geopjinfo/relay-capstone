import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';

/** Plain SQL files, applied in name order; resolves the same from src and dist. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export interface MigrateOptions {
  readonly databaseUrl: string;
  readonly log?: (message: string) => void;
}

/** Applies pending migrations and returns their names. Never called at app boot (D-027). */
export async function migrate(options: MigrateOptions): Promise<readonly string[]> {
  const applied = await runner({
    databaseUrl: options.databaseUrl,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    checkOrder: true,
    // Two migrate runs at once queue on the advisory lock instead of failing.
    advisoryLockMode: 'wait',
    log: options.log ?? (() => undefined),
  });
  return applied.map((m) => m.name);
}
