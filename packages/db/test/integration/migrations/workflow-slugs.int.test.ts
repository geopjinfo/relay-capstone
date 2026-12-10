import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createDb, createRepositories } from '@relay/db';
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

describe('workflow slugs (0140)', () => {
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

  it('REQ-705: a trigger target is found by its slug inside the scoped workspace only', async () => {
    const id = await insertWorkflow(db.pool, { workspaceId: 'ws_sl' });
    await db.pool.query(`UPDATE workflows SET slug = 'billing-flow' WHERE id = $1`, [id]);
    const kdb = createDb(db.pool);
    const inB = createRepositories(kdb, { workspaceId: 'ws_sl' }).workflows;
    const inDefault = createRepositories(kdb, { workspaceId: 'ws_default' }).workflows;
    expect((await inB.getTriggerTarget('billing-flow', 'slug'))?.id).toBe(id);
    expect(await inB.getTriggerTarget('billing-flow')).toBeNull();
    // An id still resolves by slug, and a slug equal to another workflow's id wins.
    expect((await inB.getTriggerTarget(id, 'slug'))?.id).toBe(id);
    const other = await insertWorkflow(db.pool, { workspaceId: 'ws_sl' });
    await db.pool.query(`UPDATE workflows SET slug = $1 WHERE id = $2`, [id, other]);
    expect((await inB.getTriggerTarget(id, 'slug'))?.id).toBe(other);
    expect(await inDefault.getTriggerTarget('billing-flow', 'slug')).toBeNull();
  });
});
