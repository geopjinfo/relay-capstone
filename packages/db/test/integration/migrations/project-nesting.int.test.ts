import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createHierarchyRepository,
  createPool,
  createWorkflowRepository,
  withWorkspace,
  type Database,
} from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
const clients: Kysely<Database>[] = [];

/** A connection as the api role, which RLS holds to one workspace. */
function apiDb(): Kysely<Database> {
  const url = new URL(db.url);
  url.searchParams.set('options', '-c role=relay_api');
  const client = createDb(
    createPool(
      {
        connectionString: url.toString(),
        max: 1,
        applicationName: 'relay-project-nesting',
        statementTimeoutMs: 5000,
        idleInTransactionTimeoutMs: 5000,
      },
      { onIdleClientError: () => undefined },
    ),
  );
  clients.push(client);
  return client;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_other', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_other', 'Other')`);
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.destroy()));
  await db.drop();
});

/** Runs `fn` with the default workspace's hierarchy repository, as the api. */
const inDefault = <T>(fn: (h: ReturnType<typeof createHierarchyRepository>) => Promise<T>) =>
  withWorkspace(apiDb(), 'ws_default', (tx) => fn(createHierarchyRepository(tx, 'ws_default')));

async function create(name: string, parentId?: string): Promise<string> {
  const created = await inDefault((h) => h.createProject(name, parentId));
  if (created.kind !== 'created') throw new Error(`expected ${name} to be created`);
  return created.project.id;
}

/** A chain of `n` projects, root first. */
async function chain(prefix: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await create(`${prefix} ${String(i + 1)}`, ids.at(-1)));
  return ids;
}

describe('REQ-451: project nesting', () => {
  it('REQ-451: a project nests under a parent, moves, and moves back to the root', async () => {
    const [a, b] = await chain('Move', 2);
    const c = await create('Move other');
    if (a === undefined || b === undefined) throw new Error('chain');
    expect(await inDefault((h) => h.moveProject(b, c))).toMatchObject({
      kind: 'moved',
      before: a,
      after: { id: b, parent_id: c },
    });
    expect(await inDefault((h) => h.moveProject(b, null))).toMatchObject({
      kind: 'moved',
      before: c,
      after: { parent_id: null },
    });
    expect(await inDefault((h) => h.moveProject(b, null))).toMatchObject({ kind: 'unchanged' });
  });

  it('REQ-451: a project cannot go inside itself or its own projects', async () => {
    const [a, , c] = await chain('Loop', 3);
    if (a === undefined || c === undefined) throw new Error('chain');
    expect(await inDefault((h) => h.moveProject(a, a))).toEqual({ kind: 'cycle' });
    expect(await inDefault((h) => h.moveProject(a, c))).toEqual({ kind: 'cycle' });
  });

  it('REQ-451: projects nest five deep and no deeper, a moved subtree counted whole', async () => {
    const deep = await chain('Deep', 5);
    expect(await inDefault((h) => h.createProject('Sixth', deep.at(-1)))).toEqual({
      kind: 'too_deep',
    });
    const [top, sub] = await chain('Tree', 2);
    if (top === undefined || sub === undefined) throw new Error('chain');
    // Tree is two deep: under level 3 it would reach 5, under level 4 it would reach 6.
    expect(await inDefault((h) => h.moveProject(top, deep[3] ?? ''))).toEqual({
      kind: 'too_deep',
    });
    expect(await inDefault((h) => h.moveProject(top, deep[2] ?? ''))).toMatchObject({
      kind: 'moved',
    });
  });

  it('REQ-451: a parent in another workspace or missing is refused, and the default stays at the root', async () => {
    const foreign = await db.pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE workspace_id = 'ws_other' AND is_default",
    );
    const foreignId = foreign.rows[0]?.id ?? '';
    expect(await inDefault((h) => h.createProject('Stray', foreignId))).toEqual({
      kind: 'missing_parent',
    });
    expect(await inDefault((h) => h.createProject('Stray', 'prj_missing'))).toEqual({
      kind: 'missing_parent',
    });
    const parent = await create('Holder');
    const defaultId = (await inDefault((h) => h.projects())).find((p) => p.is_default)?.id ?? '';
    expect(await inDefault((h) => h.moveProject(defaultId, parent))).toEqual({ kind: 'default' });
    expect(await inDefault((h) => h.moveProject(defaultId, null))).toMatchObject({
      kind: 'unchanged',
      project: { id: defaultId, parent_id: null },
    });
  });

  it('REQ-451: the database refuses a loop, a deep tree or a foreign parent written past the API', async () => {
    const [a, b] = await chain('Raw', 2);
    const foreign = await db.pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE workspace_id = 'ws_other' AND is_default",
    );
    await expect(
      db.pool.query('UPDATE projects SET parent_id = $1 WHERE id = $2', [b, a]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'projects_parent_cycle' });
    const deep = await chain('Raw deep', 5);
    await expect(
      db.pool.query(
        "INSERT INTO projects (id, workspace_id, name, parent_id) VALUES ('prj_raw6', 'ws_default', 'Six', $1)",
        [deep.at(-1)],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'projects_parent_depth' });
    await expect(
      db.pool.query('UPDATE projects SET parent_id = $1 WHERE id = $2', [foreign.rows[0]?.id, a]),
    ).rejects.toMatchObject({ code: '23503', constraint: 'projects_parent_fkey' });
    await expect(
      db.pool.query(
        "UPDATE projects SET parent_id = $1 WHERE workspace_id = 'ws_default' AND is_default",
        [a],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'projects_default_root' });
  });

  it('REQ-451: a project holding projects cannot be deleted', async () => {
    const [a, b] = await chain('Delete', 2);
    if (a === undefined || b === undefined) throw new Error('chain');
    expect(await inDefault((h) => h.deleteProject(a))).toEqual({ kind: 'has_children' });
    expect(await inDefault((h) => h.deleteProject(b))).toMatchObject({ kind: 'deleted' });
    expect(await inDefault((h) => h.deleteProject(a))).toMatchObject({ kind: 'deleted' });
  });

  it('REQ-451: two moves racing to close a loop end with one moved and one refused', async () => {
    const x = await create('Race x');
    const y = await create('Race y');
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let movedFirst = (): void => undefined;
    const firstDone = new Promise<void>((resolve) => {
      movedFirst = resolve;
    });
    // The first move stays uncommitted, holding the tree lock, while the second one starts.
    const first = inDefault(async (h) => {
      const result = await h.moveProject(x, y);
      movedFirst();
      await held;
      return result;
    });
    let second: Promise<unknown> | undefined;
    try {
      await firstDone;
      let settled = false;
      second = inDefault((h) => h.moveProject(y, x)).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(settled).toBe(false);
      release();
      expect(await first).toMatchObject({ kind: 'moved' });
      expect(await second).toEqual({ kind: 'cycle' });
    } finally {
      release();
      await Promise.allSettled([first, second]);
    }
  });

  it('REQ-451: a parent change at REPEATABLE READ is refused, since its walk would read a stale tree', async () => {
    const [a, b] = await chain('Isolation', 2);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await expect(
        client.query('UPDATE projects SET parent_id = NULL WHERE id = $1', [b]),
      ).resolves.toMatchObject({ rowCount: 1 });
      await expect(
        client.query('UPDATE projects SET parent_id = $1 WHERE id = $2', [a, b]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'projects_parent_isolation' });
      await client.query('ROLLBACK');
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query('UPDATE projects SET parent_id = NULL WHERE id = $1', [b]);
      await client.query('UPDATE projects SET parent_id = $1 WHERE id = $2', [a, b]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('REQ-451: the workflow list takes a project with or without its nested projects', async () => {
    const [top, sub] = await chain('List', 2);
    if (top === undefined || sub === undefined) throw new Error('chain');
    const inTop = await insertWorkflow(db.pool, { id: 'wf_nest_top' });
    const inSub = await insertWorkflow(db.pool, { id: 'wf_nest_sub' });
    await db.pool.query('UPDATE workflows SET project_id = $1 WHERE id = $2', [top, inTop]);
    await db.pool.query('UPDATE workflows SET project_id = $1 WHERE id = $2', [sub, inSub]);
    const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id).sort();
    await withWorkspace(apiDb(), 'ws_default', async (tx) => {
      const workflows = createWorkflowRepository(tx, { workspaceId: 'ws_default' });
      expect(ids(await workflows.list(top))).toEqual([inTop]);
      expect(ids(await workflows.list(top, true))).toEqual([inSub, inTop].sort());
      expect(ids(await workflows.list(sub, true))).toEqual([inSub]);
      const page = await workflows.listPage({ limit: 10, projectId: top, withSubprojects: true });
      expect(ids(page.workflows)).toEqual([inSub, inTop].sort());
    });
  });
});
