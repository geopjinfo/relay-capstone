import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createExampleRepository,
  createPool,
  DEFAULT_WORKSPACE_ID,
  withWorkspace,
  type ExampleRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';

let db: TestDatabase;
let apiPool: pg.Pool;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

/** Runs as the api's login, in a workspace, so grants and row-level policies apply as in production. */
function asApi<T>(
  fn: (examples: ExampleRepository) => Promise<T>,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  return withWorkspace(createDb(apiPool), workspaceId, (ex) =>
    fn(createExampleRepository(ex, { workspaceId })),
  );
}

let n = 0;
/** A draft tagged as an example of its own template id, named the way the loader names one. */
async function example(workspaceId = DEFAULT_WORKSPACE_ID): Promise<string> {
  n += 1;
  const id = await insertWorkflow(db.pool, {
    id: `example_${String(n)}_${randomBytes(4).toString('hex')}`,
    status: 'draft',
    workspaceId,
  });
  expect(await asApi((e) => e.tag(id, `tpl_${String(n)}`), workspaceId)).toBe(true);
  return id;
}

const exists = async (id: string): Promise<boolean> =>
  (await db.pool.query('SELECT 1 FROM workflows WHERE id = $1', [id])).rowCount === 1;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('example repository', () => {
  it('REQ-346: tags a draft once per template and lists it with the workflow name', async () => {
    const id = await insertWorkflow(db.pool, { id: 'example_wf_refund_once', status: 'draft' });
    expect(await asApi((e) => e.tag(id, 'wf_refund_once'))).toBe(true);
    const again = await insertWorkflow(db.pool, { status: 'draft' });
    // A second copy of the same template is refused, so a double load adds nothing.
    expect(await asApi((e) => e.tag(again, 'wf_refund_once'))).toBe(false);
    expect(await asApi((e) => e.loadedTemplates())).toContain('wf_refund_once');
    const listed = await asApi((e) => e.list());
    expect(listed.find((x) => x.workflowId === id)).toMatchObject({
      templateId: 'wf_refund_once',
      name: 'Test workflow',
      status: 'draft',
    });
  });

  it('REQ-346: removes an untouched example draft with its child rows', async () => {
    const id = await example();
    await db.pool.query(
      `INSERT INTO workflow_ui (workspace_id, workflow_id, ui) VALUES ($1, $2, '{}')`,
      [DEFAULT_WORKSPACE_ID, id],
    );
    expect(await asApi((e) => e.remove(id))).toBe('removed');
    expect(await exists(id)).toBe(false);
    const left = await db.pool.query<{ n: string }>(
      'SELECT (SELECT count(*) FROM workflow_examples WHERE workflow_id = $1) + ' +
        '(SELECT count(*) FROM workflow_ui WHERE workflow_id = $1) AS n',
      [id],
    );
    expect(Number(left.rows[0]?.n)).toBe(0);
  });

  it('REQ-346: keeps an example that was published, ran or was edited, and says why', async () => {
    const published = await example();
    await db.pool.query(
      `INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
       SELECT workspace_id, id, 1, definition FROM workflows WHERE id = $1`,
      [published],
    );
    await db.pool.query(
      `UPDATE workflows SET status = 'published', published_at = now(), published_version = 1
        WHERE id = $1`,
      [published],
    );
    expect(await asApi((e) => e.remove(published))).toBe('published');

    const ran = await example();
    await insertQueuedRun(db.pool, { workflowId: ran });
    expect(await asApi((e) => e.remove(ran))).toBe('has_runs');

    const edited = await example();
    await db.pool.query(
      `UPDATE workflows SET definition = jsonb_set(definition, '{name}', '"Mine now"') WHERE id = $1`,
      [edited],
    );
    expect(await asApi((e) => e.remove(edited))).toBe('edited');

    const building = await example();
    await db.pool.query(
      `INSERT INTO workflow_builder_drafts (workspace_id, workflow_id, definition, ui, base_sha256)
       VALUES ($1, $2, '{}', '{}', $3)`,
      [DEFAULT_WORKSPACE_ID, building, 'a'.repeat(64)],
    );
    expect(await asApi((e) => e.remove(building))).toBe('edited');

    for (const id of [published, ran, edited, building]) expect(await exists(id)).toBe(true);
  });

  it('REQ-346: keeps an example someone attached settings to', async () => {
    const policy = await example();
    await db.pool.query(
      `INSERT INTO retry_policies (workspace_id, workflow_id, node_id, version, max_attempts,
                                   base_ms, cap_ms, retry_on, created_by)
       VALUES ($1, $2, 'n1', 1, 2, 100, 1000, '{upstream_http}', 'u1')`,
      [DEFAULT_WORKSPACE_ID, policy],
    );
    expect(await asApi((e) => e.remove(policy))).toBe('configured');
    const commented = await example();
    await db.pool.query(
      `INSERT INTO workflow_comments (workspace_id, workflow_id, id, node_id, body, author,
                                      author_label)
       VALUES ($1, $2, $3, 'n1', 'Keep this one', 'user:u1', 'Dana')`,
      [DEFAULT_WORKSPACE_ID, commented, `cmt_${randomBytes(12).toString('hex')}`],
    );
    expect(await asApi((e) => e.remove(commented))).toBe('configured');
    for (const id of [policy, commented]) expect(await exists(id)).toBe(true);
  });

  it("REQ-346: never deletes a workflow that isn't a tagged example, nor one in another workspace", async () => {
    const plain = await insertWorkflow(db.pool, { status: 'draft' });
    expect(await asApi((e) => e.remove(plain))).toBe('not_example');
    // A tagged draft whose id the loader didn't make is still not removable.
    expect(await asApi((e) => e.tag(plain, 'tpl_stray'))).toBe(true);
    expect(await asApi((e) => e.remove(plain))).toBe('not_example');
    const elsewhere = await example('ws_other');
    // The function reads the workspace from the transaction, so the default workspace's api
    // session can't reach it, even calling the function by hand.
    expect(await asApi((e) => e.remove(elsewhere))).toBe('not_found');
    const direct = await withWorkspace(createDb(apiPool), DEFAULT_WORKSPACE_ID, async (ex) => {
      const { rows } = await sql<{
        out: string;
      }>`SELECT relay_remove_example(${elsewhere}) AS out`.execute(ex);
      return rows[0]?.out;
    });
    expect(direct).toBe('not_found');
    await expect(apiPool.query('SELECT relay_remove_example($1)', [elsewhere])).rejects.toThrow(
      /needs relay.workspace_id/,
    );
    expect(await asApi((e) => e.remove('example_missing'))).toBe('not_found');
    for (const id of [plain, elsewhere]) expect(await exists(id)).toBe(true);
    expect(await asApi((e) => e.remove(elsewhere), 'ws_other')).toBe('removed');
  });

  it('REQ-346: the api role still has no DELETE on workflows; only the function removes', async () => {
    const plain = await insertWorkflow(db.pool, { status: 'draft' });
    await expect(apiPool.query('DELETE FROM workflows WHERE id = $1', [plain])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      apiPool.query('DELETE FROM workflow_examples WHERE workflow_id = $1', [plain]),
    ).rejects.toThrow(/permission denied/);
    expect(await exists(plain)).toBe(true);
  });
});
