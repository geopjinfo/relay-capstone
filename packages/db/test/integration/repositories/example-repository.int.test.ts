import { randomBytes } from 'node:crypto';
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
/** A draft tagged as an example of its own template id. */
async function example(): Promise<string> {
  n += 1;
  const id = await insertWorkflow(db.pool, { status: 'draft' });
  expect(await asApi((e) => e.tag(id, `tpl_${String(n)}`))).toBe(true);
  return id;
}

const exists = async (id: string): Promise<boolean> =>
  (await db.pool.query('SELECT 1 FROM workflows WHERE id = $1', [id])).rowCount === 1;

beforeAll(async () => {
  db = await createTestDatabase();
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
    const id = await insertWorkflow(db.pool, { status: 'draft' });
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

  it("REQ-346: never deletes a workflow that isn't a tagged example, nor one in another workspace", async () => {
    const plain = await insertWorkflow(db.pool, { status: 'draft' });
    expect(await asApi((e) => e.remove(plain))).toBe('not_example');
    const tagged = await example();
    expect(await asApi((e) => e.remove(tagged), 'ws_elsewhere')).toBe('not_found');
    expect(await asApi((e) => e.remove('wf_missing'))).toBe('not_found');
    for (const id of [plain, tagged]) expect(await exists(id)).toBe(true);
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
