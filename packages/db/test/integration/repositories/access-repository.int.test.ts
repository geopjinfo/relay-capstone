import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAccessRepository,
  createDb,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type AccessRepository,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let n = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
});
afterAll(async () => {
  await db.drop();
});

/** One transaction as the owner, rolled back when `fn` returns ok: false. */
function inScope<T>(
  fn: (access: AccessRepository) => Promise<T>,
  workspaceId = DEFAULT_SCOPE.workspaceId,
): Promise<T> {
  const uow = createUnitOfWork(createDb(db.pool), (ex) => ({
    access: createAccessRepository(ex, { workspaceId }),
  }));
  return uow
    .transaction(async ({ access }) => ({ ok: true, value: await fn(access) }))
    .then((r) => r.value);
}

async function newUser(): Promise<string> {
  n += 1;
  const id = `usr_access_${String(n)}`;
  await db.pool.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
    id,
    `access${String(n)}@example.com`,
  ]);
  return id;
}

describe('access repository', () => {
  it('REQ-213: a non-member has no access; a role is set, changed and read with its grants', async () => {
    const user = await newUser();
    const wf = await insertWorkflow(db.pool);
    expect(await inScope((a) => a.accessOf(user))).toBeNull();
    await inScope((a) => a.setRole(user, 'viewer'));
    await inScope((a) => a.setRole(user, 'approver'));
    expect(await inScope((a) => a.grant(user, wf, 'editor'))).toBe('granted');
    const got = await inScope((a) => a.accessOf(user));
    expect(got?.role).toBe('approver');
    expect([...(got?.grants ?? [])]).toEqual([[wf, 'editor']]);
    // A second grant on the same workflow replaces the first.
    expect(await inScope((a) => a.grant(user, wf, 'approver'))).toBe('granted');
    expect([...((await inScope((a) => a.accessOf(user)))?.grants ?? [])]).toEqual([
      [wf, 'approver'],
    ]);
  });

  it('REQ-213: a grant needs a membership and a workflow of the same workspace', async () => {
    const user = await newUser();
    const wf = await insertWorkflow(db.pool);
    expect(await inScope((a) => a.grant(user, wf, 'editor'))).toBe('not_member');
    await inScope((a) => a.setRole(user, 'viewer'));
    expect(await inScope((a) => a.grant(user, 'wf_missing', 'editor'))).toBe('no_workflow');
    // Another workspace's workflow is as missing as one that doesn't exist.
    const other = await insertWorkflow(db.pool, { workspaceId: 'ws_other' });
    expect(await inScope((a) => a.grant(user, other, 'editor'))).toBe('no_workflow');
    // The database refuses a role a grant can't hold.
    await expect(
      db.pool.query(
        `INSERT INTO workflow_grants (workspace_id, workflow_id, user_id, role)
         VALUES ('ws_default', $1, $2, 'owner')`,
        [wf, user],
      ),
    ).rejects.toMatchObject({ constraint: 'workflow_grants_role_check' });
  });

  it('REQ-213: removing a member removes their grants; revoking takes one grant', async () => {
    const user = await newUser();
    const a1 = await insertWorkflow(db.pool);
    const a2 = await insertWorkflow(db.pool);
    await inScope((a) => a.setRole(user, 'viewer'));
    await inScope((a) => a.grant(user, a1, 'editor'));
    await inScope((a) => a.grant(user, a2, 'approver'));
    expect(await inScope((a) => a.revokeGrant(user, a1))).toBe(true);
    expect(await inScope((a) => a.revokeGrant(user, a1))).toBe(false);
    expect(await inScope((a) => a.removeMember(user))).toBe(true);
    expect(await inScope((a) => a.removeMember(user))).toBe(false);
    const left = await db.pool.query('SELECT 1 FROM workflow_grants WHERE user_id = $1', [user]);
    expect(left.rowCount).toBe(0);
  });

  it('REQ-213: roles are per workspace, and a run or approval is found only in its own', async () => {
    const user = await newUser();
    await inScope((a) => a.setRole(user, 'owner'), 'ws_other');
    expect(await inScope((a) => a.accessOf(user))).toBeNull();
    expect((await inScope((a) => a.accessOf(user), 'ws_other'))?.role).toBe('owner');

    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
       VALUES ($1, 1, 'gate', 'approval', 'waiting')`,
      [runId],
    );
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message) VALUES ('apr_access_1', $1, 'gate', 1, 'm')`,
      [runId],
    );
    expect(await inScope((a) => a.workflowOfRun(runId))).toBe(wf);
    expect(await inScope((a) => a.workflowOfApproval('apr_access_1'))).toBe(wf);
    expect(await inScope((a) => a.workflowOfRun(runId), 'ws_other')).toBeNull();
    expect(await inScope((a) => a.workflowOfApproval('apr_access_1'), 'ws_other')).toBeNull();
    expect(await inScope((a) => a.workflowOfRun('run_missing'))).toBeNull();
  });

  it('REQ-213: deleting a user removes their memberships', async () => {
    const user = await newUser();
    await inScope((a) => a.setRole(user, 'editor'));
    await db.pool.query('DELETE FROM users WHERE id = $1', [user]);
    const left = await db.pool.query('SELECT 1 FROM workspace_memberships WHERE user_id = $1', [
      user,
    ]);
    expect(left.rowCount).toBe(0);
  });
});

it('REQ-435: a direct membership delete retries instead of waiting on the workspace lock with a row locked', async () => {
  const userId = await newUser();
  await inScope((access) => access.setRole(userId, 'viewer'));
  const holding = await db.pool.connect();
  const direct = await db.pool.connect();
  try {
    await holding.query('BEGIN');
    await holding.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('relay.members:' || $1, 0))",
      [DEFAULT_SCOPE.workspaceId],
    );
    await direct.query('BEGIN');
    await direct.query("SET LOCAL lock_timeout = '500ms'");
    await expect(
      direct.query('DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2', [
        DEFAULT_SCOPE.workspaceId,
        userId,
      ]),
    ).rejects.toMatchObject({ code: '40001' });
    await direct.query('ROLLBACK');
    const result = await holding.query(
      "UPDATE workspace_memberships SET role = 'editor' WHERE workspace_id = $1 AND user_id = $2",
      [DEFAULT_SCOPE.workspaceId, userId],
    );
    expect(result.rowCount).toBe(1);
    await holding.query('COMMIT');
  } finally {
    await direct.query('ROLLBACK');
    await holding.query('ROLLBACK');
    direct.release();
    holding.release();
  }
});

it('REQ-472: syncRole changes only an existing non-owner membership and never adds one', async () => {
  const none = await newUser();
  expect(await inScope((a) => a.syncRole(none, 'admin'))).toBeNull();
  expect(await inScope((a) => a.accessOf(none))).toBeNull();

  const owner = await newUser();
  await inScope((a) => a.setRole(owner, 'owner'));
  expect(await inScope((a) => a.syncRole(owner, 'viewer'))).toBeNull();
  expect((await inScope((a) => a.accessOf(owner)))?.role).toBe('owner');

  const member = await newUser();
  await inScope((a) => a.setRole(member, 'viewer'));
  expect(await inScope((a) => a.syncRole(member, 'viewer'))).toBeNull();
  expect(await inScope((a) => a.syncRole(member, 'editor'))).toBe('viewer');
  expect((await inScope((a) => a.accessOf(member)))?.role).toBe('editor');
  // Another workspace's membership is out of scope.
  expect(await inScope((a) => a.syncRole(member, 'admin'), 'ws_other')).toBeNull();
  expect(await inScope((a) => a.accessOf(member), 'ws_other')).toBeNull();

  // A removal that commits first wins: the sync sees no row and adds none back.
  await inScope((a) => a.removeMember(member));
  expect(await inScope((a) => a.syncRole(member, 'admin'))).toBeNull();
  expect(await inScope((a) => a.accessOf(member))).toBeNull();
});
