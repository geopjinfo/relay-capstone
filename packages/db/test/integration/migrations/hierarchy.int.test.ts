import { readdir } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createHierarchyRepository,
  createWorkflowRepository,
  migrate,
  withWorkspace,
} from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_other', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_other', 'Other')`);
});
afterAll(async () => db.drop());

// Replays the 200-odd migrations into a fresh database: up to 4.2 s on a Windows laptop.
it('REQ-448: the upgrade backfills every workspace, retains assignments and validates separately', async () => {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    await migrate({ databaseUrl: old.url, count: files.indexOf('0046_workspace_projects.sql') });
    await old.pool.query(`INSERT INTO workspaces (id, org_id, name)
      VALUES ('ws_old', 'org_default', 'Old workspace');
      INSERT INTO projects (id, workspace_id, name) VALUES ('prj_kept', 'ws_old', 'Kept')`);
    const unassigned = await insertWorkflow(old.pool);
    const assigned = await insertWorkflow(old.pool, { workspaceId: 'ws_old' });
    await old.pool.query('UPDATE workflows SET project_id = $1 WHERE id = $2', [
      'prj_kept',
      assigned,
    ]);
    await migrate({ databaseUrl: old.url, count: 3 });
    const constraint = `SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'workflows'::regclass AND conname = 'workflows_project_required'`;
    expect((await old.pool.query(constraint)).rows).toEqual([{ convalidated: false }]);
    expect(await migrate({ databaseUrl: old.url })).toEqual([
      '0049_validate_workflow_project',
      '0050_org_settings',
      '0051_webhook_kinds',
      '0052_project_nesting',
      '0053_project_grants',
      '0054_waitpoints',
      '0055_connections',
      '0056_approval_policies',
      '0057_approval_forms',
      '0058_health_snapshot',
      '0059_run_connection_pins',
      '0060_approval_expiry',
      '0061_connection_idempotency',
      '0062_slack_approvals',
      '0063_validate_slack_approvals',
      '0064_integrations',
      '0065_webhook_email_kind',
      '0066_connection_tokens',
      '0067_connection_grants',
      '0068_ai_cost_ledger',
      '0069_ai_budgets',
      '0070_ai_budget_holds',
      '0071_integration_source_url',
      '0072_teams_conversations',
      '0073_webhook_teams_bot_kind',
      '0074_approval_decisions_index',
      '0075_integration_auth',
      '0076_retry_policies',
      '0077_teams_account_links',
      '0078_validate_teams_account_links',
      '0079_mcp_connections',
      '0080_worker_operation_reads',
      '0081_workflow_git_sources',
      '0082_demo_visitors',
      '0083_approval_escalation',
      '0084_check_first_recovery',
      '0085_approval_reminders',
      '0086_run_ai_node_models',
      '0087_ai_run_keys',
      '0088_approval_assignees',
      '0089_run_route_pins',
      '0090_sample_captures',
      '0091_builder_presence',
      '0092_step_comments',
      '0093_eval_suites',
      '0094_eval_runs',
      '0095_backup_records',
      '0096_security_acceptances',
      '0097_subworkflows',
      '0098_eval_schedules',
      '0099_workflow_reviews',
      '0100_eval_run_routes',
      '0101_ai_spend_anomalies',
      '0102_prompts',
      '0103_workflow_review_comments',
      '0104_audit_workflow_edits',
      '0105_knowledge_bases',
      '0106_run_acknowledgements',
      '0107_version_git',
      '0108_workflow_test_cases',
      '0109_intake_hold',
      '0110_intake_hold_index',
      '0111_ai_health_drift',
      '0112_approval_receipts',
      '0113_integration_marks',
      '0114_workflow_examples',
      '0115_ai_insight_digests',
      '0116_secret_bindings',
      '0117_workspace_templates',
      '0118_ai_ledger_cache_hits',
      '0119_concurrency_keys',
      '0120_concurrency_keys_index',
      '0121_throttle_keys',
      '0122_validate_throttle_keys',
      '0123_builder_presence_grants',
      '0124_ai_spend_daily_delete_expired',
      '0125_ai_health_daily',
      '0126_ai_enum_drift',
      '0127_run_events_timeline',
      '0128_ai_budget_holds_api_read',
      '0129_ai_ledger_simulations',
      '0130_validate_ai_ledger_origin',
      '0131_account_tokens',
      '0132_email_outbox',
      '0133_signup_rate_scopes',
      '0134_terms_acceptances',
      '0135_tenant_lookups',
      '0136_org_plans',
      '0137_org_usage_daily',
      '0138_org_billing',
      '0139_stripe_meter_reports',
      '0140_workflow_slugs',
      '0141_workspace_list',
      '0142_role_statement_timeouts',
      '0143_jobs_org_id',
      '0144_jobs_org_validate',
      '0145_totp_enrolment',
      '0146_session_rate_scope',
      '0147_account_settings',
      '0148_identity_unlink',
      '0149_org_slugs',
      '0150_org_workspace_admin',
      '0151_archived_workspaces',
      '0152_email_verification',
      '0153_org_members',
      '0154_run_runtime_limits',
      '0155_account_deletion',
      '0156_slug_redirects',
      '0157_org_member_lock_order',
      '0158_inbound_lookups',
      '0161_audit_org_id',
      '0162_audit_org_validate',
      '0163_org_sso',
      '0164_platform_operator',
      '0165_plan_usage',
      '0166_ai_operator_key',
      '0167_org_rate_scope',
      '0168_org_count',
      '0169_support_access',
      '0170_run_agent_turns',
      '0171_sign_up',
      '0172_org_sso_signin',
      '0173_org_claim_marks',
      '0174_demo_account_role',
      '0175_org_sso_enforce',
      '0176_workspace_key_shred',
      '0177_free_plan_request_limits',
      '0178_worker_workspace_policies',
      '0179_plan_member_count',
      '0180_ai_operator_usage',
      '0181_saml_replay',
      '0182_plan_ai_spend',
      '0183_operator_request_limits',
      '0184_suspended_org_claim',
      '0185_operator_active_grant',
      '0186_org_queued_jobs',
      '0187_org_sso_saml',
      '0188_support_grant_history',
      '0189_provider_sign_up',
      '0190_health_snapshot_suspended',
      '0191_suspended_workspace_ids',
      '0192_org_usage',
      '0193_worker_org_plans',
      '0194_org_invites',
      '0195_plan_storage',
      '0196_org_invite_accept',
      '0197_access_policies',
      '0198_sso_break_glass',
      '0199_member_removal_undo',
      '0200_account_exports',
      '0201_org_make_team',
      '0202_recovery_inherited_tokens',
      '0203_recovery_inherited_tokens_backfill',
      '0204_session_policy_sweep',
      '0205_workspace_settings_checks',
      '0206_validate_workspace_settings_checks',
      '0207_support_grant_page',
      '0208_approval_votes_workspace_idx',
      '0209_demo_mock_ledger_role',
      '0210_api_key_tenant_fixed',
      '0211_demo_mock_ledger_prune',
      '0212_runs_workflow_created_id_idx',
      '0213_audit_gateway_key_revoked_idx',
    ]);
    expect(await migrate({ databaseUrl: old.url })).toEqual([]);
    expect((await old.pool.query(constraint)).rows).toEqual([{ convalidated: true }]);
    expect((await old.pool.query('SELECT id FROM organizations')).rows).toEqual([
      { id: 'org_default' },
    ]);
    expect(
      (await old.pool.query('SELECT workspace_id FROM projects WHERE is_default ORDER BY 1')).rows,
    ).toEqual([{ workspace_id: 'ws_default' }, { workspace_id: 'ws_old' }]);
    const assignedDefault = `SELECT p.is_default FROM workflows w JOIN projects p
      ON p.id = w.project_id AND p.workspace_id = w.workspace_id WHERE w.id = $1`;
    expect((await old.pool.query(assignedDefault, [unassigned])).rows).toEqual([
      { is_default: true },
    ]);
    expect(
      (await old.pool.query('SELECT project_id FROM workflows WHERE id = $1', [assigned])).rows,
    ).toEqual([{ project_id: 'prj_kept' }]);
    const newId = await insertWorkflow(old.pool, { workspaceId: 'ws_old' });
    expect((await old.pool.query(assignedDefault, [newId])).rows).toEqual([{ is_default: true }]);
  } finally {
    await old.drop();
  }
}, 15_000);

it('REQ-448: workspace RLS denies unscoped and foreign reads and writes, with no worker grant', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_api');
    for (const table of ['organizations', 'workspaces', 'projects', 'org_memberships']) {
      expect((await client.query(`SELECT * FROM ${table}`)).rowCount).toBe(0);
    }
    await client.query("SELECT set_config('relay.workspace_id', 'ws_default', true)");
    expect((await client.query('SELECT id FROM organizations')).rows).toEqual([
      { id: 'org_default' },
    ]);
    expect((await client.query('SELECT id FROM workspaces')).rows).toEqual([{ id: 'ws_default' }]);
    expect(
      (await client.query("SELECT id FROM projects WHERE workspace_id = 'ws_other'")).rowCount,
    ).toBe(0);
    expect(
      (await client.query("UPDATE organizations SET name = 'foreign' WHERE id = 'org_other'"))
        .rowCount,
    ).toBe(0);
    expect((await client.query('DELETE FROM projects WHERE is_default')).rowCount).toBe(0);
    await expect(
      client.query(
        "INSERT INTO projects (id, workspace_id, name) VALUES ('prj_no', 'ws_other', 'No')",
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_worker');
    await expect(client.query('SELECT id FROM projects')).rejects.toMatchObject({ code: '42501' });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

it('REQ-448: default project assignment preserves RLS denials for unscoped and foreign workflow writes', async () => {
  const client = await db.pool.connect();
  try {
    for (const workspaceId of [null, 'ws_default']) {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      if (workspaceId !== null) {
        await client.query("SELECT set_config('relay.workspace_id', $1, true)", [workspaceId]);
      }
      await expect(
        client.query(`INSERT INTO workflows (id, name, status, definition, workspace_id)
          VALUES ('wf_denied', 'Denied', 'draft', '{}', 'ws_other')`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    }
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

it('REQ-448: project management and workflow filters obey workspace and organization roles', async () => {
  const workflow = await insertWorkflow(db.pool, { id: 'wf_project_first' });
  await insertWorkflow(db.pool);
  const second = await insertWorkflow(db.pool, { id: 'wf_project_second' });
  await db.pool.query('UPDATE workflows SET created_at = $1 WHERE id IN ($2, $3)', [
    '2026-12-05T00:00:00.000Z',
    workflow,
    second,
  ]);
  await insertWorkflow(db.pool, { workspaceId: 'ws_other' });
  await db.pool.query(`INSERT INTO users (id, email) VALUES ('usr_org_admin', 'admin@example.test');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_org_admin', 'org_default', 'admin')`);
  const api = new URL(db.url);
  api.searchParams.set('options', '-c role=relay_api');
  const connection = createDb(
    createPool(
      {
        connectionString: api.toString(),
        max: 1,
        applicationName: 'relay-hierarchy-test',
        statementTimeoutMs: 5000,
        idleInTransactionTimeoutMs: 5000,
      },
      { onIdleClientError: () => undefined },
    ),
  );
  try {
    await withWorkspace(connection, 'ws_default', async (tx) => {
      const hierarchy = createHierarchyRepository(tx, 'ws_default');
      const workflows = createWorkflowRepository(tx, { workspaceId: 'ws_default' });
      expect(await hierarchy.renameOrganization('New org', 'usr_outsider')).toBeUndefined();
      expect(await hierarchy.renameOrganization('New org', 'usr_org_admin')).toEqual({
        before: 'Default organization',
        after: { id: 'org_default', name: 'New org' },
      });
      expect(await hierarchy.renameWorkspace('New workspace')).toMatchObject({
        before: 'Default workspace',
        after: { name: 'New workspace' },
      });
      const created = await hierarchy.createProject('Delivery');
      if (created.kind !== 'created') throw new Error('expected a project');
      const { project } = created;
      expect(await hierarchy.renameProject(project.id, 'Updated')).toMatchObject({
        before: 'Delivery',
        after: { name: 'Updated' },
      });
      expect(await hierarchy.renameProject('prj_missing', 'Updated')).toBeUndefined();
      const other = await db.pool.query<{ id: string }>(
        "SELECT id FROM projects WHERE workspace_id = 'ws_other' AND is_default",
      );
      expect(other.rows).toHaveLength(1);
      expect(await hierarchy.assignProject(workflow, other.rows[0]?.id ?? '')).toBeUndefined();
      expect(await hierarchy.assignProject('wf_missing', project.id)).toBeUndefined();
      expect(await workflows.list(other.rows[0]?.id ?? '')).toEqual([]);
      const defaultProjectId =
        (await hierarchy.projects()).find((item) => item.is_default)?.id ?? '';
      expect(await hierarchy.assignProject(workflow, project.id)).toEqual({
        before: defaultProjectId,
      });
      expect(await hierarchy.assignProject(second, project.id)).toEqual({
        before: defaultProjectId,
      });
      expect((await workflows.list(project.id)).map(({ id }) => id)).toEqual([workflow, second]);
      const firstPage = await workflows.listPage({ limit: 1, projectId: project.id });
      expect(firstPage.workflows.map(({ id }) => id)).toEqual([workflow]);
      if (firstPage.next === null) throw new Error('expected another project workflow');
      const secondPage = await workflows.listPage({
        limit: 1,
        projectId: project.id,
        after: firstPage.next,
      });
      expect(secondPage.workflows.map(({ id }) => id)).toEqual([second]);
      expect(secondPage.next).toBeNull();
      expect(await hierarchy.deleteProject(project.id)).toEqual({ kind: 'occupied' });
      expect(await hierarchy.deleteProject(defaultProjectId)).toEqual({ kind: 'default' });
      expect(await hierarchy.deleteProject('prj_missing')).toEqual({ kind: 'missing' });
      await hierarchy.assignProject(workflow, defaultProjectId);
      await hierarchy.assignProject(second, defaultProjectId);
      expect(await hierarchy.deleteProject(project.id)).toEqual({
        kind: 'deleted',
        name: 'Updated',
      });
    });
  } finally {
    await connection.destroy();
  }
});

it('REQ-448: the API can edit hierarchy names but cannot change ownership or default markers', async () => {
  const privileges = await db.pool.query<{
    table_name: string;
    column_name: string;
    privilege_type: string;
  }>(
    `SELECT table_name, column_name, privilege_type
     FROM information_schema.role_column_grants
     WHERE grantee = 'relay_api' AND table_schema = current_schema()
       AND table_name IN ('organizations', 'workspaces', 'projects', 'org_memberships')
       AND privilege_type IN ('INSERT', 'UPDATE')
     ORDER BY 1, 2, 3`,
  );
  expect(privileges.rows).toEqual([
    { table_name: 'organizations', column_name: 'name', privilege_type: 'UPDATE' },
    { table_name: 'projects', column_name: 'id', privilege_type: 'INSERT' },
    { table_name: 'projects', column_name: 'name', privilege_type: 'INSERT' },
    { table_name: 'projects', column_name: 'name', privilege_type: 'UPDATE' },
    // REQ-451: nesting; the trigger and the composite key hold the tree's rules.
    { table_name: 'projects', column_name: 'parent_id', privilege_type: 'INSERT' },
    { table_name: 'projects', column_name: 'parent_id', privilege_type: 'UPDATE' },
    { table_name: 'projects', column_name: 'workspace_id', privilege_type: 'INSERT' },
    { table_name: 'workspaces', column_name: 'name', privilege_type: 'UPDATE' },
  ]);
});

it('REQ-448: a delete racing an uncommitted assignment waits and then reports the project occupied', async () => {
  const workflow = await insertWorkflow(db.pool, { id: 'wf_project_race' });
  const api = new URL(db.url);
  api.searchParams.set('options', '-c role=relay_api');
  const connect = () =>
    createDb(
      createPool(
        {
          connectionString: api.toString(),
          max: 1,
          applicationName: 'relay-hierarchy-race',
          statementTimeoutMs: 5000,
          idleInTransactionTimeoutMs: 5000,
        },
        { onIdleClientError: () => undefined },
      ),
    );
  const assigner = connect();
  const deleter = connect();
  let release = (): void => undefined;
  let assignment: Promise<void> | undefined;
  let deletion: Promise<unknown> | undefined;
  try {
    const project = await withWorkspace(assigner, 'ws_default', async (tx) => {
      const created = await createHierarchyRepository(tx, 'ws_default').createProject('Race');
      if (created.kind !== 'created') throw new Error('expected a project');
      return created.project;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let assigned = (): void => undefined;
    const ready = new Promise<void>((resolve) => {
      assigned = resolve;
    });
    assignment = withWorkspace(assigner, 'ws_default', async (tx) => {
      await createHierarchyRepository(tx, 'ws_default').assignProject(workflow, project.id);
      assigned();
      await held;
    });
    await ready;
    let settled = false;
    deletion = withWorkspace(deleter, 'ws_default', (tx) =>
      createHierarchyRepository(tx, 'ws_default').deleteProject(project.id),
    ).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    release();
    await assignment;
    expect(await deletion).toEqual({ kind: 'occupied' });
  } finally {
    // On a failed assertion, end the held transaction so the clients close promptly.
    release();
    await Promise.allSettled([assignment, deletion]);
    await assigner.destroy();
    await deleter.destroy();
  }
});

it('REQ-430: the settings checks are added NOT VALID and validated in the next migration', async () => {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    await migrate({
      databaseUrl: old.url,
      count: files.indexOf('0205_workspace_settings_checks.sql') + 1,
    });
    const names = [
      'workspace_settings_changed_by_check',
      'workspace_settings_key_check',
      'workspace_settings_value_size_check',
    ];
    const checks = `SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'workspace_settings'::regclass AND conname = ANY('{${names.join(',')}}')
      ORDER BY conname`;
    expect((await old.pool.query(checks)).rows).toEqual(
      names.map((conname) => ({ conname, convalidated: false })),
    );
    await migrate({ databaseUrl: old.url, count: 1 });
    expect((await old.pool.query(checks)).rows).toEqual(
      names.map((conname) => ({ conname, convalidated: true })),
    );
  } finally {
    await old.drop();
  }
});
