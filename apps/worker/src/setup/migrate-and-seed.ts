import { readFileSync } from 'node:fs';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  loadSeeds,
  migrate,
} from '@relay/db';

export interface MigrateAndSeedOptions {
  readonly databaseUrl: string;
  /** The folder holding node_catalog.json and seed_workflows.json. */
  readonly packDataDir: URL;
  readonly log: (message: string) => void;
  /** False skips the pack's demo workflows (production without RELAY_SEED_DEMO, REQ-276). */
  readonly seed?: boolean;
}

export interface MigrateAndSeedResult {
  readonly applied: readonly string[];
  readonly inserted: readonly string[];
  readonly existing: readonly string[];
}

const readJson = (dir: URL, name: string): unknown =>
  JSON.parse(readFileSync(new URL(name, dir), 'utf8'));

/**
 * The one-shot compose step (REQ-067, D-026): migrations first, then the insert-if-absent seed
 * loader. A second run applies nothing and inserts nothing.
 */
export async function migrateAndSeed(
  options: MigrateAndSeedOptions,
): Promise<MigrateAndSeedResult> {
  const applied = await migrate({ databaseUrl: options.databaseUrl, log: options.log });
  if (options.seed === false) {
    options.log('demo seeds skipped (production without RELAY_SEED_DEMO=true)');
    return { applied, inserted: [], existing: [] };
  }
  const pool = createPool(
    {
      connectionString: options.databaseUrl,
      max: 1,
      applicationName: 'relay-migrate',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    {
      onIdleClientError: (err) => {
        options.log(`idle client failed: ${err.message}`);
      },
    },
  );
  try {
    const uow = createUnitOfWork(createDb(pool), createRepositories);
    const seeded = await loadSeeds(uow, {
      catalog: readJson(options.packDataDir, 'node_catalog.json'),
      seeds: readJson(options.packDataDir, 'seed_workflows.json'),
    });
    return { applied, inserted: seeded.inserted, existing: seeded.existing };
  } finally {
    await pool.end();
  }
}
