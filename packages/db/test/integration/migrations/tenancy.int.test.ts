import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ORG_ID, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

const TENANT_TABLES = ['workflows', 'runs', 'steps', 'approvals', 'jobs'] as const;

async function rejects(sql: string, params: unknown[], constraint: string): Promise<void> {
  await expect(db.pool.query(sql, params)).rejects.toMatchObject({ constraint });
}

async function addWorkspace(id: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1) ON CONFLICT DO NOTHING`,
    [id, DEFAULT_ORG_ID],
  );
}

describe('tenancy migration', () => {
  it('REQ-210: one default organization and one default workspace inside it', async () => {
    const orgs = await db.pool.query<{ id: string }>('SELECT id FROM organizations');
    expect(orgs.rows.map((r) => r.id)).toEqual([DEFAULT_ORG_ID]);
    const ws = await db.pool.query<{ id: string; org_id: string }>(
      'SELECT id, org_id FROM workspaces',
    );
    expect(ws.rows).toEqual([{ id: DEFAULT_WORKSPACE_ID, org_id: DEFAULT_ORG_ID }]);
  });

  it('REQ-210: every tenant table has a non-null workspace_id that defaults to the default workspace', async () => {
    const res = await db.pool.query<{
      table_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT table_name, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = 'workspace_id'
         AND table_name = ANY($1) ORDER BY table_name`,
      [TENANT_TABLES],
    );
    expect(res.rows.map((r) => r.table_name)).toEqual([...TENANT_TABLES].sort());
    for (const row of res.rows) {
      expect(row.is_nullable, row.table_name).toBe('NO');
      expect(row.column_default, row.table_name).toContain(`'${DEFAULT_WORKSPACE_ID}'`);
    }
  });

  it('REQ-210: rows written without a workspace land in the default one', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    for (const [table, key, id] of [
      ['workflows', 'id', wf],
      ['runs', 'id', runId],
      ['jobs', 'run_id', runId],
    ] as const) {
      const res = await db.pool.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM ${table} WHERE ${key} = $1`,
        [id],
      );
      expect(res.rows[0]?.workspace_id, table).toBe(DEFAULT_WORKSPACE_ID);
    }
  });

  it('REQ-210: a run, its job, steps and approvals cannot sit in another workspace than their parent', async () => {
    await addWorkspace('ws_other');
    const wf = await insertWorkflow(db.pool);
    await rejects(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, workspace_id)
       SELECT 'run_x1', id, definition, 'manual', 'ws_other' FROM workflows WHERE id = $1`,
      [wf],
      'runs_workflow_workspace_fk',
    );
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await rejects(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
       VALUES ($1, 1, 'n', 'notify', 'succeeded', 'ws_other')`,
      [runId],
      'steps_run_workspace_fk',
    );
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
       VALUES ($1, 1, 'gate', 'approval', 'waiting')`,
      [runId],
    );
    await rejects(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
       VALUES ('apr_x1', $1, 'gate', 1, 'm', 'ws_other')`,
      [runId],
      'approvals_run_workspace_fk',
    );
    await rejects(
      `UPDATE jobs SET workspace_id = 'ws_other' WHERE run_id = $1`,
      [runId],
      'jobs_run_workspace_fk',
    );
  });

  it('REQ-210: a workflow may sit in a project of its own workspace, and only there', async () => {
    await addWorkspace('ws_other');
    await db.pool.query(
      `INSERT INTO projects (id, workspace_id, name) VALUES ('prj_a', $1, 'A'), ('prj_b', 'ws_other', 'B')`,
      [DEFAULT_WORKSPACE_ID],
    );
    const wf = await insertWorkflow(db.pool);
    await db.pool.query(`UPDATE workflows SET project_id = 'prj_a' WHERE id = $1`, [wf]);
    await rejects(
      `UPDATE workflows SET project_id = 'prj_b' WHERE id = $1`,
      [wf],
      'workflows_project_workspace_fk',
    );
    const res = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM workflows WHERE project_id IS NULL`,
    );
    expect(Number(res.rows[0]?.n)).toBeGreaterThan(0);
  });

  it('REQ-210: users join an organization through org_memberships, one role per user and org', async () => {
    await db.pool.query(`INSERT INTO users (id, email) VALUES ('usr_a', 'A@Example.com')`);
    await rejects(
      `INSERT INTO users (id, email) VALUES ('usr_b', 'a@example.com')`,
      [],
      'users_email_key',
    );
    await db.pool.query(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_a', $1, 'owner')`,
      [DEFAULT_ORG_ID],
    );
    await rejects(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_a', $1, 'member')`,
      [DEFAULT_ORG_ID],
      'org_memberships_pkey',
    );
    await rejects(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_a', 'org_none', 'superuser')`,
      [],
      'org_memberships_role_check',
    );
    await rejects(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_a', 'org_none', 'member')`,
      [],
      'org_memberships_org_id_fkey',
    );
    const cols = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'users'`,
    );
    expect(cols.rows.map((r) => r.column_name)).not.toContain('org_id');
  });
});
