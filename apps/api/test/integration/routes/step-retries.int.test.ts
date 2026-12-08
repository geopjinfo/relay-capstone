import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, StepRetries, TriggerResponse } from '@relay/contract';
import { DEFAULT_ORG_ID } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
// The worker's rule as this deployment sets it: 3 attempts, 1 s doubling to at most 3 s.
const RULE = { HTTP_MAX_RETRIES: '2', RETRY_BASE_MS: '1000', RETRY_CAP_MS: '3000' };

let prod: ApiHarness;
let policies: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, policies, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', ...RULE } }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_RETRY_POLICIES: 'true', ...RULE } }),
    startApi(),
  ]);
  await Promise.all([publish(prod), publish(policies), publish(graded)]);
});
afterAll(async () => {
  await Promise.all([prod.close(), policies.close(), graded.close()]);
});

const send = (h: ApiHarness, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function publish(h: ApiHarness): Promise<void> {
  const created = await send(h, 'POST', '/workflows', {
    id: 'wf_retries',
    name: 'Retries',
    trigger: { type: 'manual' },
    entry: 'say',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  });
  expect(created.statusCode, created.body).toBe(201);
  expect((await send(h, 'POST', '/workflows/wf_retries/publish')).statusCode).toBe(200);
}

/** A run whose `say` step is stored as the worker would have left it. */
async function runWithStep(
  h: ApiHarness,
  row: { status: string; attempt: number; error?: unknown; retryInMs?: number },
): Promise<string> {
  const res = await send(h, 'POST', '/workflows/wf_retries/trigger', { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
  const next = row.retryInMs === undefined ? null : new Date(Date.now() + row.retryInMs);
  await sql`INSERT INTO steps (run_id, step_seq, node_id, node_type, status, attempt, error,
                               next_attempt_at)
            VALUES (${runId}, 1, 'say', 'notify', ${row.status}, ${row.attempt},
                    ${row.error === undefined ? null : JSON.stringify(row.error)}::jsonb, ${next})`.execute(
    h.db,
  );
  return runId;
}

async function retries(h: ApiHarness, runId: string, seq = 1) {
  const res = await send(h, 'GET', `/runs/${runId}/steps/${String(seq)}/retries`);
  expect(res.statusCode, res.body).toBe(200);
  return StepRetries.parse(JSON.parse(res.body));
}

describe('step retries (REQ-386)', () => {
  it('REQ-386: a failed step shows the worker rule from env, each wait and why it stopped', async () => {
    const runId = await runWithStep(prod, {
      status: 'failed',
      attempt: 3,
      error: { code: 'upstream_timeout', message: 'timed out' },
    });
    const body = await retries(prod, runId);
    expect(body).toMatchObject({
      run_id: runId,
      step_seq: 1,
      node_id: 'say',
      next_attempt_at: null,
      policy: {
        source: 'worker',
        version: null,
        max_attempts: 3,
        base_ms: 1_000,
        cap_ms: 3_000,
        retry_on: null,
      },
    });
    expect(body.attempts).toEqual([
      expect.objectContaining({
        attempt: 1,
        outcome: 'retried',
        backoff_ms: { min: 500, max: 999 },
      }),
      expect.objectContaining({
        attempt: 2,
        outcome: 'retried',
        backoff_ms: { min: 1_000, max: 1_999 },
      }),
      {
        attempt: 3,
        outcome: 'failed',
        error_code: 'upstream_timeout',
        status: null,
        class: null,
        reason: 'attempts_exhausted',
        backoff_ms: null,
      },
    ]);
  });

  it('REQ-386: a step waiting to retry gives the actual next attempt time', async () => {
    const runId = await runWithStep(prod, {
      status: 'retry_wait',
      attempt: 1,
      error: { code: 'upstream_http', message: 'busy', status: 503 },
      retryInMs: 800,
    });
    const body = await retries(prod, runId);
    expect(body.next_attempt_at).not.toBeNull();
    expect(body.attempts).toEqual([
      expect.objectContaining({ outcome: 'retried', status: 503, reason: 'transient' }),
    ]);
  });

  it('REQ-386: a failed step of a cancelled run reads as stopped, not as a retry decision', async () => {
    const runId = await runWithStep(prod, {
      status: 'failed',
      attempt: 1,
      error: { code: 'upstream_timeout', message: 'timed out' },
    });
    await sql`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = ${runId}`.execute(
      prod.db,
    );
    expect((await retries(prod, runId)).attempts).toEqual([
      expect.objectContaining({ outcome: 'stopped', error_code: 'upstream_timeout', reason: null }),
    ]);
  });

  it('REQ-386: with RELAY_RETRY_POLICIES a run follows the node version it pinned', async () => {
    const put = await send(policies, 'PUT', '/workflows/wf_retries/retry-policies/say', {
      version: 0,
      max_attempts: 5,
      base_ms: 200,
      cap_ms: 1_000,
      retry_on: ['upstream_timeout'],
    });
    expect(put.statusCode, put.body).toBe(200);
    const runId = await runWithStep(policies, {
      status: 'failed',
      attempt: 2,
      error: { code: 'upstream_http', message: 'busy', status: 503 },
    });
    // A version written after the run started doesn't reach it (REQ-584).
    const later = await send(policies, 'PUT', '/workflows/wf_retries/retry-policies/say', {
      version: 1,
      max_attempts: 2,
      base_ms: 100,
      cap_ms: 100,
      retry_on: [],
    });
    expect(later.statusCode, later.body).toBe(200);
    const body = await retries(policies, runId);
    expect(body.policy).toEqual({
      source: 'node',
      version: 1,
      max_attempts: 5,
      base_ms: 200,
      cap_ms: 1_000,
      retry_on: ['upstream_timeout'],
    });
    expect(body.attempts.map((a) => [a.outcome, a.reason, a.backoff_ms])).toEqual([
      ['retried', 'transient', { min: 100, max: 199 }],
      ['failed', 'not_in_retry_on', null],
    ]);
  });

  it('REQ-386: a missing run or step, and another workspace’s run, are 404', async () => {
    const runId = await runWithStep(prod, { status: 'succeeded', attempt: 1 });
    for (const url of [`/runs/run_missing/steps/1/retries`, `/runs/${runId}/steps/9/retries`]) {
      const res = await send(prod, 'GET', url);
      expect(res.statusCode, res.body).toBe(404);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('not_found');
    }
    const otherWs = `ws_retry_${randomUUID().slice(0, 8)}`;
    await prod.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ($2, $1, 'Other')`,
      [DEFAULT_ORG_ID, otherWs],
    );
    const wf = await insertWorkflow(prod.tdb.pool, { workspaceId: otherWs });
    const other = `run_${randomUUID()}`;
    await prod.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, workspace_id, definition_snapshot, status, trigger_type,
                         input, trace_id, started_at, finished_at)
       SELECT $1, w.id, w.workspace_id, w.definition, 'failed', 'manual', '{}', $3, now(), now()
       FROM workflows w WHERE w.id = $2`,
      [other, wf, randomUUID().replaceAll('-', '')],
    );
    await prod.tdb.pool.query(
      `INSERT INTO steps (run_id, workspace_id, step_seq, node_id, node_type, status)
       VALUES ($1, $2, 1, 'a', 'notify', 'failed')`,
      [other, otherWs],
    );
    const hidden = await send(prod, 'GET', `/runs/${other}/steps/1/retries`);
    expect(hidden.statusCode, hidden.body).toBe(404);
  });

  it('REQ-386: the graded profile has no such route', async () => {
    const runId = await runWithStep(graded, { status: 'succeeded', attempt: 1 });
    expect((await send(graded, 'GET', `/runs/${runId}/steps/1/retries`)).statusCode).toBe(404);
  });
});
