import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '@relay/db';
import { migrateAndSeed } from '../../../src/setup/migrate-and-seed.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const PACK_DATA = new URL('../../../../../pack/data/', import.meta.url);
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .map((f) => f.replace(/\.sql$/, ''))
  .sort();
const seedFile: unknown = JSON.parse(
  readFileSync(new URL('seed_workflows.json', PACK_DATA), 'utf8'),
);
const workflows: unknown =
  typeof seedFile === 'object' && seedFile !== null && 'workflows' in seedFile
    ? seedFile.workflows
    : [];
const SEEDS = (Array.isArray(workflows) ? Array.from<unknown>(workflows) : [])
  .map((w) => (typeof w === 'object' && w !== null && 'id' in w ? String(w.id) : ''))
  .sort();

let db: TestDatabase;
const run = () =>
  migrateAndSeed({ databaseUrl: db.url, packDataDir: PACK_DATA, log: () => undefined });

beforeAll(async () => {
  db = await createTestDatabase({ empty: true });
});
afterAll(async () => {
  await db.drop();
});

describe('migrate and seed', () => {
  it('REQ-067: an empty database gets every migration, then the pack seeds published', async () => {
    const first = await run();
    expect(SEEDS.length).toBeGreaterThan(0);
    expect(first.applied).toEqual(MIGRATIONS);
    expect([...first.inserted].sort()).toEqual(SEEDS);
    expect(first.existing).toEqual([]);
    const rows = await db.pool.query<{ id: string; status: string }>(
      'SELECT id, status FROM workflows ORDER BY id',
    );
    expect(rows.rows).toEqual(SEEDS.map((id) => ({ id, status: 'published' })));
  });

  it('REQ-067: running it again applies nothing and leaves an edited seed as it is', async () => {
    await db.pool.query(`UPDATE workflows SET name = 'Edited', status = 'draft' WHERE id = $1`, [
      SEEDS[0],
    ]);
    const second = await run();
    expect(second.applied).toEqual([]);
    expect(second.inserted).toEqual([]);
    expect([...second.existing].sort()).toEqual(SEEDS);
    const row = await db.pool.query<{ name: string }>('SELECT name FROM workflows WHERE id = $1', [
      SEEDS[0],
    ]);
    expect(row.rows[0]?.name).toBe('Edited');
  });

  it('REQ-067: a database it cannot reach fails the step', async () => {
    const url = new URL(db.url);
    url.pathname = '/relay_missing_database';
    await expect(
      migrateAndSeed({ databaseUrl: url.toString(), packDataDir: PACK_DATA, log: () => undefined }),
    ).rejects.toThrow();
  });
});
