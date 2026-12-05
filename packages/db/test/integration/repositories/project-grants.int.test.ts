import type { Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAccessRepository,
  createDb,
  createHierarchyRepository,
  createPool,
  withWorkspace,
  type AccessRepository,
  type Database,
} from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let n = 0;
let admin = '';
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
        applicationName: 'relay-project-grants',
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
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
});
afterAll(async () => {
  await Promise.all(clients.map((c) => c.destroy()));
  await db.drop();
});

const asApi = <T>(fn: (a: AccessRepository) => Promise<T>, workspaceId = 'ws_default') =>
  withWorkspace(apiDb(), workspaceId, (tx) => fn(createAccessRepository(tx, { workspaceId })));

async function member(role: string, workspaceId = 'ws_default'): Promise<string> {
  n += 1;
  const id = `usr_pg_${String(n)}`;
  await db.pool.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
    id,
    `pg${String(n)}@example.com`,
  ]);
  await db.pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
    [workspaceId, id, role],
  );
  return id;
}

async function project(
  name: string,
  parentId?: string,
  workspaceId = 'ws_default',
): Promise<string> {
  const created = await withWorkspace(apiDb(), workspaceId, (tx) =>
    createHierarchyRepository(tx, workspaceId).createProject(name, parentId),
  );
  if (created.kind !== 'created') throw new Error(`expected ${name} to be created`);
  return created.project.id;
}

async function workflowIn(projectId: string): Promise<string> {
  const id = await insertWorkflow(db.pool);
  await db.pool.query(`UPDATE workflows SET project_id = $1 WHERE id = $2`, [projectId, id]);
  return id;
}

describe('REQ-451: project grants', () => {
  beforeAll(async () => {
    admin = await member('admin');
  });

  it('REQ-451: only a current admin or owner can set a grant, and setting the same role changes nothing', async () => {
    const user = await member('editor');
    const top = await project('Grants caller');
    const editor = await member('editor');
    expect((await asApi((a) => a.setProjectGrant(user, top, 'viewer', editor))).outcome).toBe(
      'not_admin',
    );
    expect(await asApi((a) => a.setProjectGrant(user, top, 'viewer', admin))).toEqual({
      outcome: 'set',
      previous: null,
    });
    expect(await asApi((a) => a.setProjectGrant(user, top, 'viewer', admin))).toEqual({
      outcome: 'unchanged',
      previous: 'viewer',
    });
  });

  it('REQ-451: a grant caps every workflow in the project and the projects below it, lowest first', async () => {
    const user = await member('editor');
    const top = await project('Grants top');
    const child = await project('Grants child', top);
    const grandchild = await project('Grants grandchild', child);
    const elsewhere = await project('Grants elsewhere');
    const [inTop, inChild, inGrandchild, outside] = await Promise.all([
      workflowIn(top),
      workflowIn(child),
      workflowIn(grandchild),
      workflowIn(elsewhere),
    ]);
    expect(await asApi((a) => a.setProjectGrant(user, top, 'approver', admin))).toEqual({
      outcome: 'set',
      previous: null,
    });
    expect(await asApi((a) => a.setProjectGrant(user, grandchild, 'viewer', admin))).toEqual({
      outcome: 'set',
      previous: null,
    });
    // A wider grant lower down can't undo a narrower one above it.
    expect(await asApi((a) => a.setProjectGrant(user, child, 'editor', admin))).toEqual({
      outcome: 'set',
      previous: null,
    });
    const access = await asApi((a) => a.accessOf(user));
    expect(Object.fromEntries(access?.caps ?? [])).toEqual({
      [inTop]: 'approver',
      [inChild]: 'approver',
      [inGrandchild]: 'viewer',
    });
    expect(access?.caps.has(outside)).toBe(false);
    // Replacing a grant reports the old role.
    expect(await asApi((a) => a.setProjectGrant(user, top, 'viewer', admin))).toEqual({
      outcome: 'set',
      previous: 'approver',
    });
    expect((await asApi((a) => a.accessOf(user)))?.caps.get(inChild)).toBe('viewer');
    expect((await asApi((a) => a.projectGrants(top))).map((g) => g.role)).toEqual(['viewer']);
  });

  it('REQ-451: a grant needs a member below admin and a project in the same workspace', async () => {
    const top = await project('Grants rules');
    const stranger = `usr_pg_stranger`;
    await db.pool.query(`INSERT INTO users (id, email) VALUES ($1, 'stranger@example.com')`, [
      stranger,
    ]);
    expect((await asApi((a) => a.setProjectGrant(stranger, top, 'viewer', admin))).outcome).toBe(
      'not_member',
    );
    for (const role of ['admin', 'owner']) {
      const privileged = await member(role);
      expect(
        (await asApi((a) => a.setProjectGrant(privileged, top, 'viewer', admin))).outcome,
      ).toBe('privileged');
    }
    const user = await member('editor');
    expect(
      (await asApi((a) => a.setProjectGrant(user, 'prj_missing', 'viewer', admin))).outcome,
    ).toBe('no_project');
    const foreign = await project('Other workspace project', undefined, 'ws_other');
    expect((await asApi((a) => a.setProjectGrant(user, foreign, 'viewer', admin))).outcome).toBe(
      'no_project',
    );
    // The database refuses a role a project grant can't hold, whoever writes it.
    await expect(
      db.pool.query(
        `INSERT INTO project_grants (workspace_id, project_id, user_id, role, created_by)
         VALUES ('ws_default', $1, $2, 'admin', 'x')`,
        [top, user],
      ),
    ).rejects.toThrow(/project_grants_role_check/);
    await expect(
      db.pool.query(
        `INSERT INTO project_grants (workspace_id, project_id, user_id, role, created_by)
         VALUES ('ws_default', $1, $2, 'viewer', 'x')`,
        [foreign, user],
      ),
    ).rejects.toThrow(/project_grants_project_fk/);
  });

  it('REQ-451: a grant goes with its project or its membership, and removal reports the old role', async () => {
    const user = await member('editor');
    const doomed = await project('Grants doomed');
    const kept = await project('Grants kept');
    await asApi((a) => a.setProjectGrant(user, doomed, 'viewer', admin));
    await asApi((a) => a.setProjectGrant(user, kept, 'approver', admin));
    const deleted = await withWorkspace(apiDb(), 'ws_default', (tx) =>
      createHierarchyRepository(tx, 'ws_default').deleteProject(doomed),
    );
    expect(deleted.kind).toBe('deleted');
    expect(await asApi((a) => a.removeProjectGrant(user, doomed, admin))).toEqual({
      outcome: 'missing',
      role: null,
    });
    expect((await asApi((a) => a.removeProjectGrant(user, kept, user))).outcome).toBe('not_admin');
    expect(await asApi((a) => a.removeProjectGrant(user, kept, admin))).toEqual({
      outcome: 'removed',
      role: 'approver',
    });
    await asApi((a) => a.setProjectGrant(user, kept, 'viewer', admin));
    await db.pool.query(
      `DELETE FROM workspace_memberships WHERE workspace_id = 'ws_default' AND user_id = $1`,
      [user],
    );
    const { rows } = await db.pool.query(`SELECT 1 FROM project_grants WHERE user_id = $1`, [user]);
    expect(rows).toEqual([]);
  });

  it("REQ-451: row-level security keeps the api in its workspace's grants", async () => {
    const user = await member('editor');
    const top = await project('Grants rls');
    await asApi((a) => a.setProjectGrant(user, top, 'viewer', admin));
    expect(await asApi((a) => a.projectGrants(top), 'ws_other')).toEqual([]);
    await expect(
      withWorkspace(apiDb(), 'ws_other', (tx) =>
        tx
          .insertInto('project_grants')
          .values({
            workspace_id: 'ws_default',
            project_id: top,
            user_id: user,
            role: 'editor',
            created_by: 'x',
          })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});
