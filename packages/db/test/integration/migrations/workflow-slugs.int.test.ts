import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_sl', 'B')`);
  await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ('ws_sl', 'org_sl', 'B')`);
});
afterAll(async () => {
  await db.drop();
});

describe('workflow slugs (0132)', () => {
  it('REQ-705: an insert that names no slug gets its id as the slug, as single mode needs', async () => {
    const id = await insertWorkflow(db.pool);
    const { rows } = await db.pool.query<{ slug: string }>(
      'SELECT slug FROM workflows WHERE id = $1',
      [id],
    );
    expect(rows).toEqual([{ slug: id }]);
  });

  it('REQ-705: a slug is unique inside a workspace and free across workspaces', async () => {
    const insert = (id: string, ws: string) =>
      db.pool.query(
        `INSERT INTO workflows (id, name, status, definition, workspace_id, slug)
         VALUES ($1, 'x', 'draft', '{}'::jsonb, $2, 'shared')`,
        [id, ws],
      );
    await insert('wf_SLUGA', 'ws_default');
    await insert('wf_SLUGB', 'ws_sl');
    await expect(insert('wf_SLUGC', 'ws_sl')).rejects.toMatchObject({ code: '23505' });
  });
});
