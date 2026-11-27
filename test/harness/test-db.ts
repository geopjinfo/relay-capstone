import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { TEMPLATE_DATABASE, withDatabase } from './database-url.js';

export interface TestDatabase {
  readonly name: string;
  readonly url: string;
  /** A plain pool for fixtures and assertions; ended by drop(). */
  readonly pool: pg.Pool;
  drop(): Promise<void>;
}

async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: inject('relayPgAdminUrl') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * A fresh database cloned from the migrated template, so test files never share rows. `empty`
 * gives one with no schema at all, for tests of the migrate step itself.
 */
export async function createTestDatabase(
  options: { readonly empty?: boolean } = {},
): Promise<TestDatabase> {
  const name = `relay_test_${randomUUID().replaceAll('-', '')}`;
  const template = options.empty === true ? 'template0' : TEMPLATE_DATABASE;
  await withAdmin((c) =>
    c.query(`CREATE DATABASE ${c.escapeIdentifier(name)} TEMPLATE ${c.escapeIdentifier(template)}`),
  );
  const url = withDatabase(inject('relayPgAdminUrl'), name);
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  // pool.end() resolves before a removed client's socket closes, so drop()'s FORCE can kill it
  // mid-close; without a listener that error would surface as an uncaught exception.
  pool.on('error', () => undefined);
  return {
    name,
    url,
    pool,
    drop: async () => {
      await pool.end();
      await withAdmin((c) => c.query(`DROP DATABASE ${c.escapeIdentifier(name)} WITH (FORCE)`));
    },
  };
}
