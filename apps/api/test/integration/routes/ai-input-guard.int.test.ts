import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, ProductionRunResponse, ProductionStep, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-499 part one: a workflow's guards block publishes only with RELAY_AI_INPUT_GUARD, its runs
// need the ai_input_guard engine feature, and the production trace shows the verdict as `guard`.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let guarded: ApiHarness;
let graded: ApiHarness;
let flagOff: ApiHarness;

beforeAll(async () => {
  [guarded, graded, flagOff] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_AI_INPUT_GUARD: 'true' } }),
    startApi(),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([guarded.close(), graded.close(), flagOff.close()]);
});

function def(id: string, ai_input: string): Record<string, unknown> {
  return {
    id,
    name: `Guard ${id}`,
    trigger: { type: 'manual' },
    guards: { ai_input },
    entry: 'classify',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'classify',
        type: 'ai',
        params: {
          prompt: 'Classify: {{trigger.body.message}}',
          output_schema: {
            type: 'object',
            properties: { category: { type: 'string', enum: ['a', 'b'] } },
            required: ['category'],
          },
        },
        next: null,
      },
    ],
  };
}

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const get = (h: ApiHarness, url: string) => h.app.inject({ method: 'GET', url, headers: AUTH });

describe('REQ-499: injection guard on AI steps', () => {
  it('REQ-499: graded refuses a guards block as v1 refused an unknown key, on create and edit', async () => {
    const made = await post(graded, '/workflows', def('wf_guard_graded', 'block'));
    expect(made.statusCode, made.body).toBe(400);
    expect(errorOf(made.body)).toMatchObject({
      code: 'invalid_request',
      details: [{ code: 'invalid_request', path: 'body.guards' }],
    });
    const plain = def('wf_guard_graded', 'block');
    Reflect.deleteProperty(plain, 'guards');
    expect((await post(graded, '/workflows', plain)).statusCode).toBe(201);
    const edit = await graded.app.inject({
      method: 'PUT',
      url: '/workflows/wf_guard_graded',
      headers: JSON_AUTH,
      payload: JSON.stringify(def('wf_guard_graded', 'record')),
    });
    expect(edit.statusCode, edit.body).toBe(400);
    expect(errorOf(edit.body).code).toBe('invalid_request');
  });

  it('REQ-499: production refuses a guards block at publish as invalid_guards unless RELAY_AI_INPUT_GUARD is on', async () => {
    const made = await post(flagOff, '/workflows', def('wf_guard_off', 'block'));
    expect(made.statusCode, made.body).toBe(201);
    const res = await post(flagOff, '/workflows/wf_guard_off/publish');
    expect(res.statusCode, res.body).toBe(422);
    expect(errorOf(res.body)).toMatchObject({
      code: 'invalid_guards',
      details: [{ code: 'invalid_guards', path: 'guards' }],
    });
    const on = await post(guarded, '/workflows', def('wf_guard_on', 'block'));
    expect(on.statusCode, on.body).toBe(201);
    const published = await post(guarded, '/workflows/wf_guard_on/publish');
    expect(published.statusCode, published.body).toBe(200);
  });

  it('REQ-499: the graded document has neither the guards field nor the invalid_guards code; production has both', async () => {
    const graded_ = (await get(graded, '/docs/json')).body;
    expect(graded_).not.toContain('"guards"');
    expect(graded_).not.toContain('invalid_guards');
    const production = (await get(guarded, '/docs/json')).body;
    expect(production).toContain('"guards"');
    expect(production).toContain('invalid_guards');
  });

  it('REQ-499: a guarded run needs ai_input_guard, and its trace shows the latest verdict as guard, not as an attempt', async () => {
    const made = await post(guarded, '/workflows', def('wf_guard_trace', 'record'));
    expect(made.statusCode, made.body).toBe(201);
    expect((await post(guarded, '/workflows/wf_guard_trace/publish')).statusCode).toBe(200);
    const trig = await post(guarded, '/workflows/wf_guard_trace/trigger', {
      input: { message: 'hi' },
    });
    expect(trig.statusCode, trig.body).toBe(202);
    const runId = TriggerResponse.parse(JSON.parse(trig.body)).run_id;
    const pool = guarded.tdb.pool;
    const required = await pool.query<{ r: string[] }>(
      'SELECT required_features AS r FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.r).toEqual(['ai_input_guard']);

    // Two attempts, as the worker writes them: a retried call, then a success.
    const verdict = (flagged: boolean) => ({
      kind: 'input_guard',
      policy: 'record',
      flagged,
      score: flagged ? 1 : 0,
      rules: flagged ? ['secret_request'] : [],
    });
    const call = {
      kind: 'ai_call',
      call: 1,
      promptVersion: 'ai-node@1',
      modelRequested: 'm',
      modelReturned: 'm',
      messages: [{ role: 'user', content: 'Classify: hi' }],
      rawText: '{"category":"a"}',
      validationErrors: [],
      tokens: { prompt: 1, completion: 1 },
      finishReason: 'stop',
    };
    await pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, attempts, finished_at)
       VALUES ($1, 1, 'classify', 'ai', 'succeeded', $2, now())`,
      [runId, JSON.stringify([verdict(false), verdict(true), call])],
    );

    const step = await get(guarded, `/runs/${runId}/steps/1`);
    expect(step.statusCode, step.body).toBe(200);
    const parsed = ProductionStep.parse(JSON.parse(step.body));
    expect(parsed.guard).toEqual({
      policy: 'record',
      flagged: true,
      score: 1,
      rules: ['secret_request'],
    });
    expect(parsed.attempts.map((a) => a.kind)).toEqual(['ai_call']);
    const run = ProductionRunResponse.parse(
      JSON.parse((await get(guarded, `/runs/${runId}`)).body),
    );
    expect(run.steps[0]).toMatchObject({ guard: { flagged: true } });
  });

  it('REQ-499: require_approval publishes, needs ai_input_guard_approval, and the trace names the approval that let the input through', async () => {
    const made = await post(guarded, '/workflows', def('wf_guard_approval', 'require_approval'));
    expect(made.statusCode, made.body).toBe(201);
    expect((await post(guarded, '/workflows/wf_guard_approval/publish')).statusCode).toBe(200);
    const trig = await post(guarded, '/workflows/wf_guard_approval/trigger', {
      input: { message: 'hi' },
    });
    expect(trig.statusCode, trig.body).toBe(202);
    const runId = TriggerResponse.parse(JSON.parse(trig.body)).run_id;
    const pool = guarded.tdb.pool;
    const required = await pool.query<{ r: string[] }>(
      'SELECT required_features AS r FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.r).toEqual(['ai_input_guard', 'ai_input_guard_approval']);

    // As the worker writes it: the parked verdict, then the approved one before the call.
    const verdict = {
      kind: 'input_guard',
      policy: 'require_approval',
      flagged: true,
      score: 1,
      rules: ['secret_request'],
    };
    await pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, attempts, finished_at)
       VALUES ($1, 1, 'classify', 'ai', 'failed', $2, now())`,
      [runId, JSON.stringify([verdict, { ...verdict, approval_id: 'apr_guard_1' }])],
    );
    const parsed = ProductionStep.parse(
      JSON.parse((await get(guarded, `/runs/${runId}/steps/1`)).body),
    );
    expect(parsed.guard).toEqual({
      policy: 'require_approval',
      flagged: true,
      score: 1,
      rules: ['secret_request'],
      approval_id: 'apr_guard_1',
    });
  });
});
