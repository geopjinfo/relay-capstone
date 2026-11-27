import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Run, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { worker } from '../../support/pause.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const w = () => worker(h.db);
const BODY = { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Ticket' };

async function webhookRun(): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/hooks/wf_expense_approval',
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify(BODY),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}
async function trace(runId: string): Promise<Run> {
  const res = await h.app.inject({ method: 'GET', url: `/runs/${runId}`, headers: AUTH });
  expect(res.statusCode).toBe(200);
  // The response schema already checked it on the way out; parse again for the types.
  return Run.parse(JSON.parse(res.body));
}

describe('run trace', () => {
  it('REQ-022: a queued run shows its status, input, limits and the redacted snapshot, no steps', async () => {
    const runId = await webhookRun();
    const res = await h.app.inject({ method: 'GET', url: `/runs/${runId}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    const run = Run.parse(JSON.parse(res.body));
    expect(run).toMatchObject({
      run_id: runId,
      workflow_id: 'wf_expense_approval',
      status: 'queued',
      trigger_type: 'webhook',
      input: BODY,
      current_node_id: 'is_large',
      steps_executed: 0,
      max_steps: 20,
      started_at: null,
      duration_ms: null,
      steps: [],
    });
    expect(run.definition.trigger.secret).toBe('[Redacted]');
    expect(res.body).not.toContain('whsec_expense_774');
    expect(run.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });

  it('REQ-022, REQ-051: steps show node id, type, status, attempt, input, output, timing, attempts and tokens', async () => {
    const runId = await webhookRun();
    const lease = await w().claim(runId);
    await w().step(lease, {
      stepSeq: 1,
      nodeId: 'is_large',
      nodeType: 'condition',
      status: 'succeeded',
      attempt: 1,
      resolvedInput: { left: '250', op: 'greater_than', right: '100' },
      output: { result: true },
    });
    await w().step(
      lease,
      {
        stepSeq: 2,
        nodeId: 'classify',
        nodeType: 'ai',
        status: 'succeeded',
        attempt: 1,
        resolvedInput: { prompt: 'Classify' },
        output: { category: 'travel' },
        tokens: { prompt: 120, completion: 30 },
        attempts: [
          {
            kind: 'ai_call',
            call: 1,
            promptVersion: 'v1',
            modelRequested: 'm-1',
            modelReturned: 'm-1-2026',
            messages: [{ role: 'user', content: 'Classify' }],
            rawText: '{"category":"travel"}',
            validationErrors: [],
            tokens: { prompt: 120, completion: 30 },
            finishReason: 'stop',
          },
        ],
      },
      150,
    );
    await w().step(lease, {
      stepSeq: 3,
      nodeId: 'notify_employee',
      nodeType: 'notify',
      status: 'retry_wait',
      attempt: 1,
      idempotencyKey: `${runId}:3`,
      nextAttemptAfterMs: 30_000,
      error: { code: 'upstream_http', message: '503 from mock world', status: 503, body: { e: 1 } },
      attempts: [
        { kind: 'http_call', status: 503, replayed: false, errorCode: 'upstream_http' },
        { kind: 'http_call', status: 503, replayed: true, errorCode: 'upstream_http' },
      ],
    });
    const run = await trace(runId);
    expect(run.status).toBe('running');
    expect(run.steps_executed).toBe(3);
    expect(run.ai_tokens_used).toBe(150);
    expect(run.steps.map((s) => [s.step_seq, s.node_id, s.type, s.status])).toEqual([
      [1, 'is_large', 'condition', 'succeeded'],
      [2, 'classify', 'ai', 'succeeded'],
      [3, 'notify_employee', 'notify', 'retry_wait'],
    ]);
    const [cond, ai, notify] = run.steps;
    expect(cond).toMatchObject({
      attempt: 1,
      input: { left: '250', op: 'greater_than', right: '100' },
      output: { result: true },
      error: null,
      attempts: [],
      tokens: null,
      idempotency_key: null,
    });
    expect(cond?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(cond?.finished_at).not.toBeNull();
    expect(ai?.tokens).toEqual({ prompt: 120, completion: 30 });
    expect(ai?.attempts).toEqual([
      {
        kind: 'ai_call',
        call: 1,
        prompt_version: 'v1',
        model_requested: 'm-1',
        model_returned: 'm-1-2026',
        messages: [{ role: 'user', content: 'Classify' }],
        raw_text: '{"category":"travel"}',
        validation_errors: [],
        tokens: { prompt: 120, completion: 30 },
        finish_reason: 'stop',
      },
    ]);
    expect(notify).toMatchObject({
      idempotency_key: `${runId}:3`,
      error: { code: 'upstream_http', message: '503 from mock world', status: 503, body: { e: 1 } },
      attempts: [
        { kind: 'http_call', status: 503, replayed: false, error_code: 'upstream_http' },
        { kind: 'http_call', status: 503, replayed: true, error_code: 'upstream_http' },
      ],
      finished_at: null,
    });
    expect(notify?.next_attempt_at).not.toBeNull();
  });

  it('REQ-022: an approval step carries its approval id, and the run shows waiting_approval', async () => {
    const runId = await webhookRun();
    await w().pause(await w().claim(runId), 'apr_trace_1');
    const run = await trace(runId);
    expect(run.status).toBe('waiting_approval');
    expect(run.steps).toHaveLength(1);
    expect(run.steps[0]).toMatchObject({
      node_id: 'finance_gate',
      type: 'approval',
      status: 'waiting',
      approval_id: 'apr_trace_1',
    });
  });

  it('REQ-022: a cancelled run shows its error, cancel time, finish time and duration', async () => {
    const runId = await webhookRun();
    await w().delay(await w().claim(runId), 20_000);
    await h.app.inject({
      method: 'POST',
      url: `/runs/${runId}/cancel`,
      headers: { ...AUTH, ...JSON_TYPE },
    });
    const run = await trace(runId);
    expect(run).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
    expect(run.cancel_requested_at).not.toBeNull();
    expect(run.finished_at).not.toBeNull();
    expect(run.duration_ms).toBeGreaterThanOrEqual(0);
    expect(run.steps[0]).toMatchObject({ type: 'delay', status: 'cancelled' });
    expect(run.steps[0]?.resume_at).not.toBeNull();
  });

  it('REQ-024, REQ-025: unknown is 404 and the token is needed', async () => {
    const missing = await h.app.inject({ method: 'GET', url: '/runs/run_nope', headers: AUTH });
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
    const runId = await webhookRun();
    expect((await h.app.inject({ method: 'GET', url: `/runs/${runId}` })).statusCode).toBe(401);
  });
});
