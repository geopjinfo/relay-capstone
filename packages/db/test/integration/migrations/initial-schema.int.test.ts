import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@relay/db';
import { insertQueuedRun, insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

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
    const res = await db.pool.query<{ name: string }>('SELECT name FROM pgmigrations');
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
    ]);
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
