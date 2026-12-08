import type pg from 'pg';
import { recoveryCeilingFeature, type WorkflowDefinition } from '@relay/engine';
import { startApi } from './api-harness.js';
import { insertWorkflow, newRunId } from '../../../../test/harness/builders.js';

/** Recovery tests that don't start a worker until after admission announce its ceiling up front. */
export async function startRecoveryApi(opts: NonNullable<Parameters<typeof startApi>[0]>) {
  const api = await startApi(opts);
  const ceiling = Number(opts.env?.['ENGINE_MAX_STEPS_CEILING'] ?? '1000');
  await api.tdb.pool.query(
    `INSERT INTO worker_presence (owner, worker_version, features, seen_at)
     VALUES ('recovery-test-worker', 'test', $1, 'infinity') ON CONFLICT (owner) DO NOTHING`,
    [['failed_run_recovery', recoveryCeilingFeature(ceiling)]],
  );
  return api;
}

/** A closed failure immediately after a committed notification, ready for API recovery. */
export async function failedRecoverySource(
  pool: pg.Pool,
  options: { gate?: boolean; maxSteps?: number; workspaceId?: string } = {},
): Promise<{ source: string; workflow: string }> {
  const workspaceId = options.workspaceId ?? 'ws_default';
  const workflow = await insertWorkflow(pool, { workspaceId });
  const source = newRunId();
  const definition: WorkflowDefinition = {
    id: workflow,
    name: 'Recovery fixture',
    trigger: { type: 'manual' },
    entry: 'first',
    limits: { max_steps: options.maxSteps ?? 8 },
    nodes: [
      {
        id: 'first',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'first' },
        next: options.gate === true ? 'gate' : 'retry',
      },
      ...(options.gate === true
        ? [
            {
              id: 'gate',
              type: 'approval',
              params: { message: 'Approve original' },
              next: 'ordinary',
            },
            {
              id: 'ordinary',
              type: 'condition',
              params: { left: '1', right: '1', op: 'equals' },
              on_true: 'retry',
              on_false: 'retry',
            },
          ]
        : []),
      {
        id: 'retry',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: '{{nodes.first.output.notification_id}}' },
        next: 'tail',
      },
      {
        id: 'tail',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'tail' },
        next: null,
      },
    ],
  };
  const failedSeq = options.gate === true ? 4 : 2;
  await pool.query(
    `INSERT INTO runs (id, workspace_id, workflow_id, definition_snapshot, input, status, trigger_type,
        workflow_version, current_node_id, steps_executed, finished_at, ai_tokens_used)
      VALUES ($1, $2, $3, $4, '{"order": 7}', 'failed', 'manual', 1, 'retry', $5, now(), 57)`,
    [source, workspaceId, workflow, definition, failedSeq],
  );
  await pool.query(
    `INSERT INTO steps (workspace_id, run_id, step_seq, node_id, node_type, status, output, idempotency_key, finished_at)
      VALUES ($1, $2, 1, 'first', 'notify', 'succeeded', '{"notification_id":"from-first"}', $2 || ':1', now()),
             ($1, $2, $3, 'retry', 'notify', 'failed', NULL, NULL, now())`,
    [workspaceId, source, failedSeq],
  );
  if (options.gate === true) {
    await pool.query(
      `INSERT INTO steps (workspace_id, run_id, step_seq, node_id, node_type, status, output, finished_at)
        VALUES ($1, $2, 2, 'gate', 'approval', 'succeeded', '{"decision":"approved"}', now()),
               ($1, $2, 3, 'ordinary', 'condition', 'succeeded', '{"result":true}', now())`,
      [workspaceId, source],
    );
    await pool.query(
      `INSERT INTO approvals (workspace_id, id, run_id, step_seq, node_id, status, message, decided_by, decided_at)
        VALUES ($1, 'apr_' || $2, $2, 2, 'gate', 'approved', 'Approve {{literal}} for A', 'operator', now())`,
      [workspaceId, source],
    );
  }
  await pool.query(
    `INSERT INTO jobs (workspace_id, run_id, state, run_at) VALUES ($1, $2, 'done', now())`,
    [workspaceId, source],
  );
  return { source, workflow };
}

/**
 * REQ-481: an approved refund behind its order lookup and check, whose send may have landed: the
 * refund step closed failed after its dispatch checkpoint, so its outcome is unknown.
 */
export async function checkedFirstRecoverySource(
  pool: pg.Pool,
  options: { lookupUrl?: string; orderId?: string; workspaceId?: string } = {},
): Promise<{ source: string; workflow: string }> {
  const workspaceId = options.workspaceId ?? 'ws_default';
  const orderId = options.orderId ?? 'ord_2003';
  const workflow = await insertWorkflow(pool, { workspaceId });
  const source = newRunId();
  const definition: WorkflowDefinition = {
    id: workflow,
    name: 'Checked refund',
    trigger: { type: 'manual' },
    entry: 'gate',
    limits: { max_steps: 10 },
    nodes: [
      { id: 'gate', type: 'approval', params: { message: 'Refund?' }, next: 'refund_lookup' },
      {
        id: 'refund_lookup',
        type: 'http_request',
        params: {
          method: 'GET',
          url: options.lookupUrl ?? `https://shop.example/orders/${orderId}`,
        },
        next: 'refund_check',
      },
      {
        id: 'refund_check',
        type: 'condition',
        params: {
          left: '{{nodes.refund_lookup.output.body.status}}',
          op: 'not_equals',
          right: 'refunded',
        },
        on_true: 'refund',
        on_false: 'done',
      },
      {
        id: 'refund',
        type: 'order_action',
        params: { action: 'refund', order_id: orderId },
        next: 'done',
      },
      {
        id: 'done',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'done' },
        next: null,
      },
    ],
  };
  await pool.query(
    `INSERT INTO runs (id, workspace_id, workflow_id, definition_snapshot, input, status, trigger_type,
        workflow_version, current_node_id, steps_executed, finished_at)
      VALUES ($1, $2, $3, $4, '{}', 'failed', 'manual', 1, 'refund', 4, now())`,
    [source, workspaceId, workflow, definition],
  );
  await pool.query(
    `INSERT INTO steps (workspace_id, run_id, step_seq, node_id, node_type, status, output, finished_at)
      VALUES ($1, $2, 1, 'gate', 'approval', 'succeeded', '{"decision":"approved"}', now()),
             ($1, $2, 2, 'refund_lookup', 'http_request', 'succeeded',
               '{"status":200,"body":{"status":"processing"}}', now()),
             ($1, $2, 3, 'refund_check', 'condition', 'succeeded', '{"result":true}', now())`,
    [workspaceId, source],
  );
  await pool.query(
    `INSERT INTO approvals (workspace_id, id, run_id, step_seq, node_id, status, message, decided_by, decided_at)
      VALUES ($1, 'apr_' || $2, $2, 1, 'gate', 'approved', 'Refund?', 'operator', now())`,
    [workspaceId, source],
  );
  // Dispatch checkpoint, then a failure with no proof: the evidence trigger records `unknown`.
  await pool.query(
    `INSERT INTO steps (workspace_id, run_id, step_seq, node_id, node_type, status, idempotency_key)
      VALUES ($1, $2, 4, 'refund', 'order_action', 'dispatching', $2 || ':4')`,
    [workspaceId, source],
  );
  await pool.query(
    `UPDATE steps SET status = 'failed', finished_at = now() WHERE run_id = $1 AND step_seq = 4`,
    [source],
  );
  await pool.query(
    `INSERT INTO jobs (workspace_id, run_id, state, run_at) VALUES ($1, $2, 'done', now())`,
    [workspaceId, source],
  );
  return { source, workflow };
}
