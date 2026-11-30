import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  loadSeeds,
  SeedError,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../../pack/data/${name}`, import.meta.url), 'utf8'));
const catalog = readPack('node_catalog.json');
const seeds = readPack('seed_workflows.json');
function seedEntries(raw: unknown): Record<string, unknown>[] {
  if (typeof raw !== 'object' || raw === null || !('workflows' in raw))
    throw new Error('bad seeds');
  const { workflows } = raw;
  if (!Array.isArray(workflows)) throw new Error('bad seeds');
  return workflows.filter((w): w is Record<string, unknown> => typeof w === 'object' && w !== null);
}
const SEED_IDS = ['wf_support_triage', 'wf_expense_approval', 'wf_slow_fulfillment', 'wf_runaway'];

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-seed',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('seed loader', () => {
  it('REQ-001: publishes the four pack seeds with their original ids and definitions', async () => {
    expect(await loadSeeds(uow, { catalog, seeds })).toEqual({ inserted: SEED_IDS, existing: [] });
    const rows = await db.pool.query<{ id: string; status: string; definition: unknown }>(
      'SELECT id, status, definition FROM workflows ORDER BY id',
    );
    expect(rows.rows.map((r) => [r.id, r.status])).toEqual(
      [...SEED_IDS].sort().map((id) => [id, 'published']),
    );
    for (const row of rows.rows) {
      expect(row.definition).toEqual(seedEntries(seeds).find((w) => w['id'] === row.id));
    }
  });

  it('REQ-001: a second load changes nothing and never reverts an edit made through the API', async () => {
    await db.pool.query(
      `UPDATE workflows SET name = 'Edited', status = 'draft', published_at = NULL, published_version = NULL
       WHERE id = 'wf_runaway'`,
    );
    expect(await loadSeeds(uow, { catalog, seeds })).toEqual({ inserted: [], existing: SEED_IDS });
    const row = await db.pool.query<{ name: string }>(
      `SELECT name FROM workflows WHERE id = 'wf_runaway'`,
    );
    expect(row.rows[0]?.name).toBe('Edited');
  });

  it('REQ-001: a seed that fails publish validation is refused and nothing is inserted', async () => {
    await db.pool.query("UPDATE workflows SET status = 'draft', published_version = NULL");
    await db.pool.query('DELETE FROM workflow_versions');
    await db.pool.query('DELETE FROM workflows');
    const broken = {
      workflows: seedEntries(seeds).map((w) =>
        w['id'] === 'wf_runaway' ? { ...w, entry: 'nowhere' } : w,
      ),
    };
    await expect(loadSeeds(uow, { catalog, seeds: broken })).rejects.toBeInstanceOf(SeedError);
    const count = await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM workflows');
    expect(count.rows[0]?.n).toBe('0');
  });
});
