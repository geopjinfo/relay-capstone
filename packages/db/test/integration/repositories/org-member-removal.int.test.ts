import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgRepository, type OrgRepository } from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login, so the functions run with the grants the api has (REQ-733, D-2404).
let db: TestDatabase;
let apiPool: pg.Pool;
let orgs: OrgRepository;

const OWN = 'usr_r_own';
const ADM = 'usr_r_adm';
const MEM = 'usr_r_mem';
const BOB = 'usr_r_bob';
const PAT = 'usr_r_pat';
const WSO = 'usr_r_wso';
const OUT = 'usr_r_out';

async function gate(
  wf: string,
  node: string,
  required: number,
  approvers: string[],
  input: Record<string, unknown> = {},
  assigneePath: string | null = null,
): Promise<string> {
  await db.pool.query(
    `INSERT INTO approval_policies (workspace_id, workflow_id, node_id, version, required_approvals,
       approver_user_ids, created_by, assignee_input_path)
     VALUES ('ws_r_a', $1, $2, 1, $3, $4, $5, $6)`,
    [wf, node, required, approvers, OWN, assigneePath],
  );
  const run = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                       input, trace_id)
     SELECT $1, w.id, w.workspace_id, w.definition, 'waiting_approval', 'manual', $2, $3
       FROM workflows w WHERE w.id = $4`,
    [run, input, randomBytes(16).toString('hex'), wf],
  );
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
     VALUES ($1, 1, $2, 'approval', 'waiting', 'ws_r_a')`,
    [run, node],
  );
  const id = `apr_${randomBytes(6).toString('hex')}`;
  await db.pool.query(
    `INSERT INTO approvals (id, run_id, workspace_id, node_id, step_seq, message)
     VALUES ($1, $2, 'ws_r_a', $3, 1, 'm')`,
    [id, run, node],
  );
  return id;
}

async function rolesOf(user: string): Promise<unknown> {
  const res = await db.pool.query(
    `SELECT (SELECT json_agg(json_build_array(org_id, role, created_at) ORDER BY org_id)
               FROM org_memberships WHERE user_id = $1) AS org,
            (SELECT json_agg(json_build_array(workspace_id, role, created_at) ORDER BY workspace_id)
               FROM workspace_memberships WHERE user_id = $1) AS ws`,
    [user],
  );
  return res.rows[0];
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email) VALUES
      ('${OWN}', 'own@example.com'), ('${ADM}', 'adm@example.com'), ('${MEM}', 'mem@example.com'),
      ('${BOB}', 'bob@example.com'), ('${PAT}', 'pat@example.com'), ('${WSO}', 'wso@example.com'),
      ('${OUT}', 'out@example.com');
    INSERT INTO organizations (id, name, slug, personal) VALUES ('org_r', 'Rem', 'rem', false);
    INSERT INTO workspaces (id, org_id, name, slug) VALUES
      ('ws_r_a', 'org_r', 'A', 'aaa'), ('ws_r_b', 'org_r', 'B', 'bbb');
    INSERT INTO org_memberships (user_id, org_id, role, created_at) VALUES
      ('${OWN}', 'org_r', 'owner', now()), ('${ADM}', 'org_r', 'admin', now()),
      ('${MEM}', 'org_r', 'member', now() - interval '30 days'), ('${BOB}', 'org_r', 'member', now()),
      ('${PAT}', 'org_r', 'member', now());
    INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES
      ('ws_r_a', '${OWN}', 'owner', now()), ('ws_r_b', '${OWN}', 'owner', now()),
      ('ws_r_a', '${MEM}', 'editor', now() - interval '20 days'),
      ('ws_r_b', '${MEM}', 'viewer', now() - interval '10 days'),
      ('ws_r_a', '${BOB}', 'approver', now()), ('ws_r_a', '${PAT}', 'viewer', now()),
      ('ws_r_b', '${WSO}', 'editor', now());
    INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes, created_by_user_id,
                          revoked_at)
    VALUES
      ('key_r_live', 'ws_r_a', 'k', 'rly_test_remkey01', decode(repeat('04', 32), 'hex'),
       '{workflows:read}', '${MEM}', NULL),
      ('key_r_old', 'ws_r_a', 'k', 'rly_test_remkey02', decode(repeat('05', 32), 'hex'),
       '{workflows:read}', '${MEM}', now() - interval '1 day');
  `);
  const wf = await insertWorkflow(db.pool, { workspaceId: 'ws_r_a' });
  // Two needed from Mia and Bob: Bob alone can't finish it.
  await gate(wf, 'two_of_two', 2, [MEM, BOB]);
  // One needed: Bob still can.
  await gate(wf, 'one_of_two', 1, [MEM, BOB]);
  // Mia voted already; her vote stays.
  const voted = await gate(wf, 'voted', 2, [MEM, BOB]);
  await db.pool.query(
    `INSERT INTO approval_votes (approval_id, workspace_id, user_id, role)
     VALUES ($1, 'ws_r_a', '${MEM}', 'editor')`,
    [voted],
  );
  // The run's input names her as the assignee.
  await gate(wf, 'assignee', 1, [BOB], { owner: 'MEM@example.com' }, 'owner');
  // Anyone may decide: she isn't named.
  await gate(wf, 'anyone', 1, []);
  const login = `relay_rem_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  orgs = createOrgRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('member removal impact and undo (REQ-733, D-2404)', () => {
  it('REQ-733: says which waiting approvals name the member, which would stall, and which they voted on', async () => {
    expect(await orgs.removalImpact(ADM, 'org_r', MEM)).toEqual({
      blocked: null,
      apiKeys: 1,
      approvalsNamed: 3,
      approvalsStalled: 1,
      approvalsVoted: 1,
    });
    // Leaving yourself gets the same answer; anyone else's needs an owner or admin.
    expect(await orgs.removalImpact(MEM, 'org_r', MEM)).toMatchObject({ approvalsNamed: 3 });
    expect(await orgs.removalImpact(MEM, 'org_r', BOB)).toBe('denied');
    expect(await orgs.removalImpact(OUT, 'org_r', MEM)).toBe('denied');
    expect(await orgs.removalImpact(ADM, 'org_r', OWN)).toMatchObject({ blocked: 'protected' });
    expect(await orgs.removalImpact(ADM, 'org_r', OUT)).toMatchObject({ blocked: 'not_member' });
  });

  it('REQ-733: undo puts back org and workspace roles with their join dates, and only the keys the removal revoked', async () => {
    const before = await rolesOf(MEM);
    expect(await orgs.removeMember(ADM, 'org_r', MEM)).toBe('done');
    expect(await rolesOf(MEM)).toEqual({ org: null, ws: null });
    // Only an owner or admin brings someone back.
    expect(await orgs.undoRemoval(MEM, 'org_r', MEM)).toBe('denied');
    expect(await orgs.undoRemoval(BOB, 'org_r', MEM)).toBe('denied');
    expect(await orgs.undoRemoval(OWN, 'org_r', MEM)).toBe('done');
    expect(await rolesOf(MEM)).toEqual(before);
    const keys = await db.pool.query(
      `SELECT id, revoked_at IS NOT NULL AS revoked FROM api_keys
        WHERE created_by_user_id = '${MEM}' ORDER BY id`,
    );
    expect(keys.rows).toEqual([
      { id: 'key_r_live', revoked: false },
      { id: 'key_r_old', revoked: true },
    ]);
    // Done once.
    expect(await orgs.undoRemoval(OWN, 'org_r', MEM)).toBe('not_found');
  });

  it('REQ-733: a key revoked again after the removal stays revoked', async () => {
    expect(await orgs.removeMember(ADM, 'org_r', MEM)).toBe('done');
    await db.pool.query(
      `UPDATE api_keys SET revoked_at = now() + interval '1 second' WHERE id = 'key_r_live'`,
    );
    expect(await orgs.undoRemoval(ADM, 'org_r', MEM)).toBe('done');
    const key = await db.pool.query(
      `SELECT revoked_at IS NOT NULL AS revoked FROM api_keys WHERE id = 'key_r_live'`,
    );
    expect(key.rows[0]).toEqual({ revoked: true });
  });

  it('REQ-733: no undo after 15 minutes, or once they are back another way', async () => {
    expect(await orgs.removeMember(ADM, 'org_r', MEM)).toBe('done');
    await db.pool.query(
      `UPDATE org_member_removals SET removed_at = now() - interval '16 minutes'
        WHERE user_id = '${MEM}' AND undone_at IS NULL`,
    );
    expect(await orgs.undoRemoval(ADM, 'org_r', MEM)).toBe('not_found');
    await db.pool.query(
      `UPDATE org_member_removals SET removed_at = now() WHERE user_id = '${MEM}' AND undone_at IS NULL`,
    );
    await db.pool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ('ws_r_b', '${MEM}', 'viewer')`,
    );
    expect(await orgs.undoRemoval(ADM, 'org_r', MEM)).toBe('already_member');
  });

  it('REQ-733: leaving keeps nothing to undo; a workspace-only member comes back without an org role', async () => {
    expect(await orgs.removeMember(PAT, 'org_r', PAT)).toBe('done');
    expect(await orgs.undoRemoval(ADM, 'org_r', PAT)).toBe('not_found');
    const before = await rolesOf(WSO);
    expect(await orgs.removeMember(ADM, 'org_r', WSO)).toBe('done');
    expect(await orgs.undoRemoval(ADM, 'org_r', WSO)).toBe('done');
    expect(await rolesOf(WSO)).toEqual(before);
    expect(await orgs.undoRemoval(ADM, 'org_r', OUT)).toBe('not_found');
  });
});
