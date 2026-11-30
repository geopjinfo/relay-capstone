import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS_DIR } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const VERSIONS_MIGRATION = '0015_workflow_versions';
const before = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .findIndex((f) => f.startsWith(VERSIONS_MIGRATION));

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ empty: true });
});
afterAll(async () => {
  await db.drop();
});

describe('workflow versions migration on an existing database', () => {
  it('REQ-220: every published workflow becomes version 1, drafts get none, and older runs keep no version', async () => {
    expect(before).toBeGreaterThan(0);
    await migrate({ databaseUrl: db.url, count: before });
    const def = (id: string) => ({
      id,
      name: id,
      trigger: { type: 'manual' },
      entry: 'n',
      limits: { max_steps: 5 },
      nodes: [{ id: 'n', type: 'delay', params: { seconds: 1 } }],
    });
    await db.pool.query(
      `INSERT INTO workflows (id, name, status, definition, published_at)
       VALUES ('wf_old_pub', 'p', 'published', $1, '2026-11-01T00:00:00Z'),
              ('wf_old_draft', 'd', 'draft', $2, NULL)`,
      [def('wf_old_pub'), def('wf_old_draft')],
    );
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type)
       VALUES ('run_old', 'wf_old_pub', $1, 'manual')`,
      [def('wf_old_pub')],
    );

    expect(await migrate({ databaseUrl: db.url })).toContain(VERSIONS_MIGRATION);

    const versions = await db.pool.query<{ workflow_id: string; version: number; at: boolean }>(
      `SELECT workflow_id, version, created_at = '2026-11-01T00:00:00Z' AS at FROM workflow_versions`,
    );
    expect(versions.rows).toEqual([{ workflow_id: 'wf_old_pub', version: 1, at: true }]);
    const wfs = await db.pool.query<{ id: string; published_version: number | null }>(
      `SELECT id, published_version FROM workflows ORDER BY id`,
    );
    expect(wfs.rows).toEqual([
      { id: 'wf_old_draft', published_version: null },
      { id: 'wf_old_pub', published_version: 1 },
    ]);
    const run = await db.pool.query<{ workflow_version: number | null }>(
      `SELECT workflow_version FROM runs WHERE id = 'run_old'`,
    );
    expect(run.rows[0]?.workflow_version).toBeNull();
  });
});
