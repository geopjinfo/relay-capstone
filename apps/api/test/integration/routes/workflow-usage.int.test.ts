import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { ErrorBody, TriggerResponse, ValidateResponse, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let prodOff: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, prodOff, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_WORKFLOW_USAGE: 'false' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), prodOff.close(), graded.close()]);
});

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const usage = {
  when_to_use: 'A customer chat message that needs an answer or an order lookup.',
  input_schema: {
    type: 'object',
    properties: { text: { type: 'string' }, order_id: { type: 'string' } },
    additionalProperties: false,
  },
  examples: [{ name: 'question', input: { text: 'where is my parcel?' } }],
  returns: 'A reply posted back to the chat.',
};

const definition = (id: string, withUsage: unknown = usage): Record<string, unknown> => ({
  id,
  name: id,
  usage: withUsage,
  trigger: { type: 'manual' },
  entry: 'a',
  limits: { max_steps: 5 },
  nodes: [
    { id: 'a', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' }, next: null },
  ],
});

async function createAndPublish(h: ApiHarness, def: Record<string, unknown>) {
  expect((await post(h, '/workflows', def)).statusCode).toBe(201);
  return post(h, `/workflows/${String(def['id'])}/publish`);
}

describe('workflow usage block (REQ-620)', () => {
  it('REQ-620: under production the block publishes and reads back unchanged', async () => {
    const res = await createAndPublish(prod, definition('wf_usage_ok'));
    expect(res.statusCode).toBe(200);
    const read = await prod.app.inject({
      method: 'GET',
      url: '/workflows/wf_usage_ok',
      headers: AUTH,
    });
    expect(Workflow.parse(JSON.parse(read.body)).definition.usage).toEqual(usage);
  });

  it('REQ-620: under graded publish refuses the block with invalid_usage, so v1 definitions are unchanged', async () => {
    const res = await createAndPublish(graded, definition('wf_usage_graded'));
    expect(res.statusCode).toBe(422);
    const body = ErrorBody.parse(JSON.parse(res.body));
    expect(body.error.code).toBe('invalid_usage');
    expect(body.error.details).toEqual([
      { code: 'invalid_usage', path: 'usage', message: 'usage needs RELAY_WORKFLOW_USAGE' },
    ]);
  });

  it('REQ-620: with RELAY_WORKFLOW_USAGE=false under production publish refuses it too', async () => {
    const res = await createAndPublish(prodOff, definition('wf_usage_off'));
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_usage');
  });

  it('REQ-620: validate names an example that does not fit input_schema', async () => {
    const bad = { ...usage, examples: [{ name: 'typo', input: { txt: 'hi' } }] };
    const res = await post(prod, '/workflows/validate', definition('wf_usage_bad', bad));
    expect(res.statusCode).toBe(200);
    const got = ValidateResponse.parse(JSON.parse(res.body));
    expect(got.valid).toBe(false);
    expect(got.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_usage', 'usage.examples.0.input'],
    ]);
  });

  it('REQ-620: a malformed block is the 400 create gives for any bad shape', async () => {
    const res = await post(prod, '/workflows', definition('wf_usage_shape', { when_to_use: '' }));
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
  });

  it('REQ-620: create and update both answer 400 for each malformed block shape', async () => {
    const bad: unknown[] = [
      { when_to_use: '' },
      { when_to_use: 'x', extra: 1 },
      { when_to_use: 'x', input_schema: [] },
      {
        when_to_use: 'x',
        input_schema: { type: 'object' },
        examples: [{ name: 'a', input: 'text' }],
      },
      {
        when_to_use: 'x',
        input_schema: { type: 'object' },
        examples: Array.from({ length: 11 }, (_, i) => ({ name: `e${String(i)}`, input: {} })),
      },
    ];
    expect((await post(prod, '/workflows', definition('wf_usage_upd'))).statusCode).toBe(201);
    for (const [i, block] of bad.entries()) {
      const created = await post(
        prod,
        '/workflows',
        definition(`wf_usage_bad_${String(i)}`, block),
      );
      expect(created.statusCode, `create ${String(i)}`).toBe(400);
      const updated = await prod.app.inject({
        method: 'PUT',
        url: '/workflows/wf_usage_upd',
        headers: JSON_HEADERS,
        payload: JSON.stringify(definition('wf_usage_upd', block)),
      });
      expect(updated.statusCode, `update ${String(i)}`).toBe(400);
      expect(ErrorBody.parse(JSON.parse(updated.body)).error.code).toBe('invalid_request');
    }
  });

  it('REQ-620: a run snapshot leaves the usage block out, since the worker never reads it', async () => {
    expect((await createAndPublish(prod, definition('wf_usage_snap'))).statusCode).toBe(200);
    const res = await post(prod, '/workflows/wf_usage_snap/trigger', { input: {} });
    expect(res.statusCode).toBe(202);
    const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
    const row = await sql<{ has_usage: boolean }>`
      SELECT definition_snapshot ? 'usage' AS has_usage FROM runs WHERE id = ${runId}`.execute(
      prod.db,
    );
    expect(row.rows[0]?.has_usage).toBe(false);
  });
  it('REQ-620: a deeply nested example answers 400, not a stack overflow', async () => {
    const depth = 100_000;
    const input = '{"a":'.repeat(depth) + '{}' + '}'.repeat(depth);
    const body = JSON.stringify(definition('wf_usage_deep')).replace(
      '"examples":[{"name":"question","input":{"text":"where is my parcel?"}}]',
      `"examples":[{"name":"deep","input":${input}}]`,
    );
    expect(body.length).toBeGreaterThan(depth * 6);
    const res = await prod.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: JSON_HEADERS,
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
  });

  it('REQ-620: an example nested 6,000 levels deep inside the byte cap answers 400 on create, update and validate', async () => {
    const depth = 6_000;
    const input = `{"a":${'['.repeat(depth)}${']'.repeat(depth)}}`;
    const body = (id: string) =>
      JSON.stringify(definition(id)).replace(
        '"examples":[{"name":"question","input":{"text":"where is my parcel?"}}]',
        `"examples":[{"name":"deep","input":${input}}]`,
      );
    expect(body('wf_usage_deep2').length).toBeLessThan(16 * 1024 + 1_000);
    expect((await post(prod, '/workflows', definition('wf_usage_deep_upd'))).statusCode).toBe(201);
    const calls = [
      { method: 'POST' as const, url: '/workflows', payload: body('wf_usage_deep2') },
      {
        method: 'PUT' as const,
        url: '/workflows/wf_usage_deep_upd',
        payload: body('wf_usage_deep_upd'),
      },
      { method: 'POST' as const, url: '/workflows/validate', payload: body('wf_usage_deep3') },
    ];
    for (const call of calls) {
      const res = await prod.app.inject({ ...call, headers: JSON_HEADERS });
      expect(res.statusCode, call.url).toBe(400);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
    }
  });
});
