import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepositories, migrate, type Database } from '@relay/db';
import { insertQueuedRun, insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

const insertApiKey = `INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes)
                      VALUES ($1, 'ws_default', 'admin', 'rly_test_abcd1234', $2, $3)`;
const apiKeyScopeValidation = `SELECT convalidated FROM pg_constraint
                               WHERE conrelid = 'api_keys'::regclass AND conname = 'api_keys_scopes_check'`;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

async function rejects(sql: string, params: unknown[], constraint: string): Promise<void> {
  await expect(db.pool.query(sql, params)).rejects.toMatchObject({ constraint });
}

async function insertStep(
  runId: string,
  seq: number,
  status: string,
  key: string | null = null,
): Promise<void> {
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key, next_attempt_at)
     VALUES ($1, $2, 'n', 'notify', $3, $4, CASE WHEN $3 = 'retry_wait' THEN now() END)`,
    [runId, seq, status, key],
  );
}

describe('initial migration', () => {
  it('D-060: running migrate again applies nothing', async () => {
    expect(await migrate({ databaseUrl: db.url })).toEqual([]);
    const res = await db.pool.query<{ name: string }>('SELECT name FROM pgmigrations ORDER BY id');
    expect(res.rows.map((r) => r.name)).toEqual([
      '0001_init',
      '0002_runs_list_index',
      '0003_tenancy',
      '0004_api_keys',
      '0005_db_roles',
      '0006_workspace_rls',
      '0007_local_login',
      '0008_user_identities',
      '0009_roles',
      '0010_run_list_filters',
      '0011_approval_list_index',
      '0012_trigger_idempotency',
      '0013_approver_identity',
      '0015_workflow_versions',
      '0016_secrets',
      '0017_run_secret_pins',
      '0018_login_throttle',
      '0019_engine_features',
      '0020_audit_events',
      '0021_rate_limits',
      '0022_run_events',
      '0023_schedules',
      '0024_run_events_workspace',
      '0025_run_cancel_reason',
      '0026_run_rerun',
      '0027_bulk_actions',
      '0028_retention',
      '0029_job_priority',
      '0030_job_wake',
      '0031_webhooks',
      '0032_sealed_totp',
      '0033_workflow_ui',
      '0034_workflow_builder_drafts',
      '0035_workflow_samples',
      '0036_failure_routing',
      '0037_jobs_hygiene',
      '0038_workspace_settings',
      '0039_api_key_settings_scope',
      '0040_validate_api_key_scopes',
      '0043_workspace_members',
      '0044_failed_run_recovery',
      '0045_validate_recovery_steps',
      '0046_workspace_projects',
      '0047_backfill_workflow_projects',
      '0048_require_workflow_project',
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
  });

  it('REQ-430: workspace settings constraints reject malformed and oversized rows', async () => {
    const base = `INSERT INTO workspace_settings (workspace_id, key, value, version, changed_by)
                  VALUES ('ws_default', $1, $2, 1, $3)`;
    await expect(db.pool.query(base, ['Not-A-Key', '1', 'usr_owner'])).rejects.toMatchObject({
      code: '23514',
      constraint: 'workspace_settings_key_check',
    });
    await expect(db.pool.query(base, ['api_key', '1', 'u'.repeat(129)])).rejects.toMatchObject({
      code: '23514',
      constraint: 'workspace_settings_changed_by_check',
    });
    await expect(
      db.pool.query(base, ['api_key', JSON.stringify({ payload: 'x'.repeat(2050) }), 'usr_owner']),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'workspace_settings_value_size_check',
    });
  });

  it('REQ-446: the validated API key scope constraint accepts new and original scopes and rejects unknown and empty scopes', async () => {
    const { rows } = await db.pool.query<{ convalidated: boolean }>(apiKeyScopeValidation);
    expect(rows).toEqual([{ convalidated: true }]);
    const hash = (id: string) => createHash('sha256').update(id).digest();
    await expect(
      db.pool.query(insertApiKey, ['key_settings', hash('key_settings'), ['settings:manage']]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      db.pool.query(insertApiKey, ['key_runs', hash('key_runs'), ['runs:read']]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await rejects(
      insertApiKey,
      ['key_unknown', hash('key_unknown'), ['settings:manage', 'settings:unknown']],
      'api_keys_scopes_check',
    );
    await rejects(insertApiKey, ['key_empty', hash('key_empty'), []], 'api_keys_scopes_check');
  });

  // Replays the 200-odd migrations into a fresh database: up to 4.1 s on a Windows laptop.
  it('REQ-446: a key created before 0039 survives replacement and validation of the scope constraint', async () => {
    const fresh = await createTestDatabase({ empty: true });
    try {
      const migrations = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
      const before0039 = migrations.indexOf('0039_api_key_settings_scope.sql');
      const before0040 = migrations.indexOf('0040_validate_api_key_scopes.sql');
      expect(await migrate({ databaseUrl: fresh.url, count: before0039 })).toContain(
        '0038_workspace_settings',
      );
      const keyId = 'key_before_0039';
      const scopes = ['runs:read'];
      await fresh.pool.query(insertApiKey, [
        keyId,
        createHash('sha256').update(keyId).digest(),
        scopes,
      ]);

      expect(await migrate({ databaseUrl: fresh.url, count: before0040 - before0039 })).toEqual([
        '0039_api_key_settings_scope',
      ]);
      const installed = await fresh.pool.query<{ convalidated: boolean }>(apiKeyScopeValidation);
      expect(installed.rows).toEqual([{ convalidated: false }]);

      expect(await migrate({ databaseUrl: fresh.url })).toContain('0040_validate_api_key_scopes');
      const validated = await fresh.pool.query<{ convalidated: boolean }>(apiKeyScopeValidation);
      expect(validated.rows).toEqual([{ convalidated: true }]);
      const key = await fresh.pool.query<{ scopes: string[] }>(
        'SELECT scopes FROM api_keys WHERE id = $1',
        [keyId],
      );
      expect(key.rows).toEqual([{ scopes }]);
    } finally {
      await fresh.drop();
    }
  }, 15_000);

  it('REQ-644: jobs reserves heap space and vacuums at a lower scale factor', async () => {
    const { rows } = await db.pool.query<{ reloptions: string[] }>(
      `SELECT reloptions FROM pg_class WHERE oid = 'jobs'::regclass`,
    );
    expect(rows[0]?.reloptions).toEqual(
      expect.arrayContaining(['fillfactor=70', 'autovacuum_vacuum_scale_factor=0.01']),
    );
  });

  it('REQ-644: the leased jobs index uses run_at and no jobs index uses lease_expires_at', async () => {
    const { rows } = await db.pool.query<{ name: string; definition: string; valid: boolean }>(
      `SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'jobs'::regclass`,
    );
    const leased = rows.find((index) => index.name === 'jobs_leased_run_at_idx');
    expect(leased?.valid).toBe(true);
    expect(leased?.definition).toMatch(/USING btree \(run_at\) WHERE \(state = 'leased'::text\)$/);
    expect(rows.some((index) => index.name === 'jobs_leased_expiry_idx')).toBe(false);
    expect(rows.some((index) => index.definition.includes('lease_expires_at'))).toBe(false);
  });

  it('REQ-644: the migration-managed app roles set a 30-second idle transaction default', async () => {
    const { rows } = await db.pool.query<{ rolname: string; rolconfig: string[] }>(
      `SELECT rolname, rolconfig FROM pg_roles
        WHERE rolname IN ('relay_api', 'relay_worker', 'relay_purge') ORDER BY rolname`,
    );
    expect(rows.map((row) => row.rolname)).toEqual(['relay_api', 'relay_purge', 'relay_worker']);
    for (const row of rows) {
      expect(row.rolconfig).toContain('idle_in_transaction_session_timeout=30s');
    }
  });

  // Replays 200-odd migrations into a fresh database and tries 0037 thrice: up to 3.3 s on Windows.
  it('REQ-644: 0037 refuses to drop the old index while the prebuilt one is invalid or a different shape', async () => {
    const fresh = await createTestDatabase({ empty: true });
    try {
      // Numbering skips one file, so count the migrations ahead of 0037 rather than trust its number.
      const all = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
      const before = await migrate({
        databaseUrl: fresh.url,
        count: all.indexOf('0037_jobs_hygiene.sql'),
      });
      expect(before.at(-1)).toBe('0036_failure_routing');
      const oldIndex = async (): Promise<string | null> =>
        (
          await fresh.pool.query<{ idx: string | null }>(
            `SELECT to_regclass('jobs_leased_expiry_idx')::text AS idx`,
          )
        ).rows[0]?.idx ?? null;

      await fresh.pool.query(
        `CREATE INDEX jobs_leased_run_at_idx ON jobs (lease_expires_at) WHERE state = 'leased'`,
      );
      await expect(migrate({ databaseUrl: fresh.url })).rejects.toThrow(/jobs_leased_run_at_idx/);
      expect(await oldIndex()).toBe('jobs_leased_expiry_idx');

      await fresh.pool.query('DROP INDEX jobs_leased_run_at_idx');
      await fresh.pool.query(
        `CREATE INDEX jobs_leased_run_at_idx ON jobs (run_at) WHERE state = 'leased'`,
      );
      // Stands in for a failed CREATE INDEX CONCURRENTLY, which leaves the index invalid.
      await fresh.pool.query(
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'jobs_leased_run_at_idx'::regclass`,
      );
      await expect(migrate({ databaseUrl: fresh.url })).rejects.toThrow(/jobs_leased_run_at_idx/);
      expect(await oldIndex()).toBe('jobs_leased_expiry_idx');

      await fresh.pool.query(
        `UPDATE pg_index SET indisvalid = true WHERE indexrelid = 'jobs_leased_run_at_idx'::regclass`,
      );
      expect(await migrate({ databaseUrl: fresh.url })).toContain('0037_jobs_hygiene');
      expect(await oldIndex()).toBeNull();
    } finally {
      await fresh.drop();
    }
  }, 15_000);

  it('REQ-287: approval_votes has a valid index on workspace_id', async () => {
    const { rows } = await db.pool.query<{ definition: string; valid: boolean }>(
      `SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
         FROM pg_index i
        WHERE i.indexrelid = to_regclass('approval_votes_workspace_id_idx')
          AND i.indrelid = 'approval_votes'::regclass`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.valid).toBe(true);
    expect(rows[0]?.definition).toMatch(/ON \S*approval_votes USING btree \(workspace_id\)$/);
  });

  it('REQ-287: the approval_votes workspace index migration refuses an invalid prebuilt index', async () => {
    const fresh = await createTestDatabase({ empty: true });
    try {
      const all = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
      const name = all.find((f) => f.endsWith('_approval_votes_workspace_idx.sql'));
      expect(name).toBeDefined();
      await migrate({ databaseUrl: fresh.url, count: all.indexOf(name ?? '') });
      await fresh.pool.query(
        'CREATE INDEX approval_votes_workspace_id_idx ON approval_votes (workspace_id)',
      );
      // Stands in for a failed CREATE INDEX CONCURRENTLY prebuild, which leaves it invalid.
      await fresh.pool.query(
        `UPDATE pg_index SET indisvalid = false
          WHERE indexrelid = 'approval_votes_workspace_id_idx'::regclass`,
      );
      await expect(migrate({ databaseUrl: fresh.url })).rejects.toThrow(
        /approval_votes_workspace_id_idx/,
      );

      await fresh.pool.query(
        `UPDATE pg_index SET indisvalid = true
          WHERE indexrelid = 'approval_votes_workspace_id_idx'::regclass`,
      );
      expect(await migrate({ databaseUrl: fresh.url })).toContain(name?.replace(/\.sql$/, ''));
    } finally {
      await fresh.drop();
    }
  });

  it('REQ-376: migration 0212 refuses a prebuilt runs_workflow_created_id_idx that is a different index or invalid', async () => {
    const fresh = await createTestDatabase({ empty: true });
    try {
      const all = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
      const name = all.find((f) => f.endsWith('_runs_workflow_created_id_idx.sql'));
      expect(name).toBeDefined();
      await migrate({ databaseUrl: fresh.url, count: all.indexOf(name ?? '') });
      // The right name without the id tiebreak, which IF NOT EXISTS alone would keep.
      await fresh.pool.query(
        'CREATE INDEX runs_workflow_created_id_idx ON runs (workflow_id, created_at DESC)',
      );
      await expect(migrate({ databaseUrl: fresh.url })).rejects.toThrow(
        /runs_workflow_created_id_idx/,
      );

      await fresh.pool.query('DROP INDEX runs_workflow_created_id_idx');
      await fresh.pool.query(
        'CREATE INDEX runs_workflow_created_id_idx ON runs (workflow_id, created_at DESC, id DESC)',
      );
      // Stands in for a failed CREATE INDEX CONCURRENTLY prebuild, which leaves it invalid.
      await fresh.pool.query(
        `UPDATE pg_index SET indisvalid = false
          WHERE indexrelid = 'runs_workflow_created_id_idx'::regclass`,
      );
      await expect(migrate({ databaseUrl: fresh.url })).rejects.toThrow(
        /runs_workflow_created_id_idx/,
      );

      await fresh.pool.query(
        `UPDATE pg_index SET indisvalid = true
          WHERE indexrelid = 'runs_workflow_created_id_idx'::regclass`,
      );
      expect(await migrate({ databaseUrl: fresh.url })).toContain(name?.replace(/\.sql$/, ''));
    } finally {
      await fresh.drop();
    }
  });

  it('REQ-644: renewing a lease increments the jobs HOT update counter', async () => {
    const workflowId = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId });
    const owner = 'hot-worker';
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = $2, lease_version = 1,
                       lease_expires_at = now() - interval '1 second'
        WHERE run_id = $1`,
      [runId, owner],
    );
    const kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool: db.pool }) });
    await kdb.connection().execute(async (connection) => {
      const readHotUpdates = async (): Promise<number> => {
        const { rows } = await sql<{ hot: string }>`
          SELECT n_tup_hot_upd AS hot FROM pg_stat_user_tables WHERE relid = 'jobs'::regclass
        `.execute(connection);
        return Number(rows[0]?.hot);
      };
      const before = await readHotUpdates();
      await createRepositories(connection).jobs.heartbeat({
        runId,
        owner,
        leaseVersion: 1,
        leaseMs: 20_000,
        reclaimed: false,
      });
      const { rows } = await sql<{ available: boolean }>`
        SELECT to_regprocedure('pg_catalog.pg_stat_force_next_flush()') IS NOT NULL AS available
      `.execute(connection);
      if (rows[0]?.available === true) {
        // The write and forced flush must use the same backend.
        await sql`SELECT pg_catalog.pg_stat_force_next_flush()`.execute(connection);
      }
      await expect.poll(readHotUpdates, { timeout: 5_000 }).toBe(before + 1);
    });
  });

  it('D-060: a workflow is draft or published and nothing else', async () => {
    await insertWorkflow(db.pool, { status: 'draft' });
    await rejects(
      `INSERT INTO workflows (id, name, status, definition) VALUES ('wf_x', 'x', 'archived', '{}')`,
      [],
      'workflows_status_check',
    );
  });

  it('D-060: a run keeps its definition snapshot when the workflow changes', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `UPDATE workflows SET definition = jsonb_set(definition, '{name}', '"edited"') WHERE id = $1`,
      [wf],
    );
    const res = await db.pool.query<{ name: string }>(
      `SELECT definition_snapshot->>'name' AS name FROM runs WHERE id = $1`,
      [runId],
    );
    expect(res.rows[0]?.name).toBe('Test workflow');
    await expect(
      db.pool.query(`INSERT INTO runs (id, workflow_id, trigger_type) VALUES ($1, $2, 'manual')`, [
        newRunId(),
        wf,
      ]),
    ).rejects.toMatchObject({ code: '23502', column: 'definition_snapshot' });
  });

  it('REQ-233: a schedule run carries its occurrence, no other run does, and an occurrence runs once', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await rejects(
      `UPDATE runs SET trigger_type = 'cron' WHERE id = $1`,
      [runId],
      'runs_trigger_type_check',
    );
    await rejects(
      `UPDATE runs SET trigger_type = 'schedule' WHERE id = $1`,
      [runId],
      'runs_scheduled_for_check',
    );
    await rejects(
      `UPDATE runs SET scheduled_for = now() WHERE id = $1`,
      [runId],
      'runs_scheduled_for_check',
    );
    const occurrence = '2026-03-08T07:00:00Z';
    await db.pool.query(
      `UPDATE runs SET trigger_type = 'schedule', scheduled_for = $2 WHERE id = $1`,
      [runId, occurrence],
    );
    await rejects(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, scheduled_for)
       SELECT $1, id, definition, 'schedule', $3 FROM workflows WHERE id = $2`,
      [newRunId(), wf, occurrence],
      'runs_schedule_occurrence_key',
    );
  });

  it('REQ-238: only on_failure runs carry failure_of and each failed run has one handler', async () => {
    const wf = await insertWorkflow(db.pool);
    const failed = await insertQueuedRun(db.pool, { workflowId: wf });
    const handler = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = $1`, [
      failed,
    ]);
    await rejects(
      `UPDATE runs SET failure_of = $2 WHERE id = $1`,
      [handler, failed],
      'runs_failure_of_check',
    );
    await db.pool.query(
      `UPDATE runs SET trigger_type = 'on_failure', failure_of = $2 WHERE id = $1`,
      [handler, failed],
    );
    await rejects(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, failure_of)
       SELECT $1, id, definition, 'on_failure', $3 FROM workflows WHERE id = $2`,
      [newRunId(), wf, failed],
      'runs_failure_of_key',
    );
  });

  it('REQ-238: a handler re-run keeps its trigger type when retention clears rerun_of', async () => {
    const wf = await insertWorkflow(db.pool);
    const handler = await insertQueuedRun(db.pool, { workflowId: wf });
    const rerun = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `UPDATE runs SET trigger_type = 'on_failure', failure_of = 'run_failed' WHERE id = $1`,
      [handler],
    );
    await db.pool.query(
      `UPDATE runs SET trigger_type = 'on_failure', rerun_of = $2 WHERE id = $1`,
      [rerun, handler],
    );
    await db.pool.query(`DELETE FROM jobs WHERE run_id = $1`, [handler]);
    await db.pool.query(`DELETE FROM runs WHERE id = $1`, [handler]);
    const result = await db.pool.query(
      `SELECT trigger_type, failure_of, rerun_of FROM runs WHERE id = $1`,
      [rerun],
    );
    expect(result.rows).toEqual([{ trigger_type: 'on_failure', failure_of: null, rerun_of: null }]);
  });

  it('REQ-230: a re-run names a run of its workspace, never itself, and outlives its purged original', async () => {
    const wf = await insertWorkflow(db.pool);
    const original = await insertQueuedRun(db.pool, { workflowId: wf });
    const again = await insertQueuedRun(db.pool, { workflowId: wf });
    await rejects(`UPDATE runs SET rerun_of = id WHERE id = $1`, [again], 'runs_rerun_of_not_self');
    await rejects(
      `UPDATE runs SET rerun_of = 'run_nowhere' WHERE id = $1`,
      [again],
      'runs_rerun_of_fkey',
    );
    await db.pool.query(`UPDATE runs SET rerun_of = $2 WHERE id = $1`, [again, original]);
    await db.pool.query(`DELETE FROM jobs WHERE run_id = $1`, [original]);
    await db.pool.query(`DELETE FROM runs WHERE id = $1`, [original]);
    const res = await db.pool.query<{ rerun_of: string | null; workspace_id: string }>(
      `SELECT rerun_of, workspace_id FROM runs WHERE id = $1`,
      [again],
    );
    expect(res.rows[0]).toEqual({ rerun_of: null, workspace_id: 'ws_default' });
  });

  it('D-060: a run status outside the contract set is rejected, and only terminal runs are finished', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await rejects(`UPDATE runs SET status = 'paused' WHERE id = $1`, [runId], 'runs_status_check');
    await rejects(
      `UPDATE runs SET status = 'succeeded' WHERE id = $1`,
      [runId],
      'runs_finished_iff_terminal',
    );
    await db.pool.query(`UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = $1`, [
      runId,
    ]);
  });

  it('D-060: a step_seq has one row, and a run has at most one open step', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await insertStep(runId, 1, 'succeeded');
    await rejects(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status) VALUES ($1, 1, 'n', 'notify', 'failed')`,
      [runId],
      'steps_run_seq_key',
    );
    await insertStep(runId, 2, 'waiting');
    await rejects(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, next_attempt_at)
       VALUES ($1, 3, 'n', 'notify', 'retry_wait', now())`,
      [runId],
      'steps_one_open_per_run',
    );
  });

  it('D-060: the stored key is {run_id}:{step_seq}, unique, and required while dispatching', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await insertStep(runId, 1, 'dispatching', `${runId}:1`);
    await rejects(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
       VALUES ($1, 2, 'n', 'notify', 'succeeded', $2)`,
      [runId, `${runId}:2:attempt-1`],
      'steps_key_is_run_and_seq',
    );
    await rejects(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status) VALUES ($1, 2, 'n', 'notify', 'dispatching')`,
      [runId],
      'steps_dispatching_has_key',
    );
  });

  it('D-060: an approval is bound to its gate step and carries a decider only when decided', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await rejects(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message) VALUES ('apr_1', $1, 'gate', 1, 'm')`,
      [runId],
      'approvals_gate_step_fk',
    );
    await insertStep(runId, 1, 'waiting');
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message) VALUES ('apr_1', $1, 'gate', 1, 'm')`,
      [runId],
    );
    await rejects(
      `UPDATE approvals SET status = 'approved' WHERE id = 'apr_1'`,
      [],
      'approvals_decided_iff_decision',
    );
    await rejects(
      `UPDATE approvals SET status = 'closed', decided_by = 'x', decided_at = now() WHERE id = 'apr_1'`,
      [],
      'approvals_decided_iff_decision',
    );
    await db.pool.query(
      `UPDATE approvals SET status = 'approved', decided_by = 'demo', decided_at = now() WHERE id = 'apr_1'`,
    );
  });

  it('D-060: a run has one job row, and a leased job always has an owner and an expiry', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await rejects(`INSERT INTO jobs (run_id, state) VALUES ($1, 'ready')`, [runId], 'jobs_pkey');
    await rejects(
      `UPDATE jobs SET state = 'leased' WHERE run_id = $1`,
      [runId],
      'jobs_lease_iff_leased',
    );
    await rejects(
      `UPDATE jobs SET lease_owner = 'w' WHERE run_id = $1`,
      [runId],
      'jobs_lease_iff_leased',
    );
  });
});
