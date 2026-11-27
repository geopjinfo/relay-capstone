import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Run, TriggerResponse, Workflow } from '@relay/contract';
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
const SECRET = 'whsec_round_trip_42';
const TOKEN_HEADER = 'Bearer upstream-token-xyz';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

function definition(id: string): Record<string, unknown> {
  return {
    id,
    name: 'Redaction',
    trigger: { type: 'webhook', secret: SECRET },
    entry: 'call',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: {
          method: 'POST',
          url: 'http://mock-world:9000/orders',
          headers: { Authorization: TOKEN_HEADER, 'X-Trace': 'keep-me' },
        },
        next: null,
      },
    ],
  };
}
const send = (method: 'POST' | 'PUT' | 'GET', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: { ...AUTH, ...JSON_TYPE },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });
const stored = async (id: string) =>
  (
    await h.db
      .selectFrom('workflows')
      .select('definition')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).definition;

describe('redaction on reads', () => {
  it('REQ-045: credential headers in node params are redacted, other headers kept', async () => {
    const created = await send('POST', '/workflows', definition('wf_red_1'));
    expect(created.statusCode).toBe(201);
    const read = await send('GET', '/workflows/wf_red_1');
    for (const res of [created, read]) {
      const wf = Workflow.parse(JSON.parse(res.body));
      expect(wf.definition.nodes[0]?.params?.['headers']).toEqual({
        Authorization: '[Redacted]',
        'X-Trace': 'keep-me',
      });
      expect(res.body).not.toContain('upstream-token-xyz');
      expect(res.body).not.toContain(SECRET);
    }
  });

  it('REQ-045: a GET then PUT round trip keeps the stored secrets, and the webhook still opens', async () => {
    await send('POST', '/workflows', definition('wf_red_2'));
    const read = Workflow.parse(JSON.parse((await send('GET', '/workflows/wf_red_2')).body));
    const put = await send('PUT', '/workflows/wf_red_2', { ...read.definition, name: 'Renamed' });
    expect(put.statusCode).toBe(200);
    expect(await stored('wf_red_2')).toMatchObject({
      name: 'Renamed',
      trigger: { secret: SECRET },
      nodes: [{ params: { headers: { Authorization: TOKEN_HEADER, 'X-Trace': 'keep-me' } } }],
    });
    expect((await send('POST', '/workflows/wf_red_2/publish')).statusCode).toBe(200);
    const hook = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_red_2',
      headers: { ...JSON_TYPE, 'x-relay-secret': SECRET },
      payload: '{}',
    });
    expect(hook.statusCode).toBe(202);
    const placeholder = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_red_2',
      headers: { ...JSON_TYPE, 'x-relay-secret': '[Redacted]' },
      payload: '{}',
    });
    expect(placeholder.statusCode).toBe(403);
  });

  it('REQ-045: a new secret in a PUT rotates it', async () => {
    await send('POST', '/workflows', definition('wf_red_3'));
    const def = definition('wf_red_3');
    await send('PUT', '/workflows/wf_red_3', {
      ...def,
      trigger: { type: 'webhook', secret: 'whsec_new_1' },
    });
    expect(await stored('wf_red_3')).toMatchObject({ trigger: { secret: 'whsec_new_1' } });
  });

  it('REQ-045: the placeholder with nothing stored behind it is refused as a secret', async () => {
    const create = await send('POST', '/workflows', {
      ...definition('wf_red_4'),
      trigger: { type: 'webhook', secret: '[Redacted]' },
    });
    expect(create.statusCode).toBe(400);
    expect(errorOf(create.body).details?.[0]?.path).toBe('body.trigger.secret');
    await send('POST', '/workflows', definition('wf_red_5'));
    const def = definition('wf_red_5');
    const node = { id: 'call', type: 'http_request', next: null };
    const put = await send('PUT', '/workflows/wf_red_5', {
      ...def,
      nodes: [
        {
          ...node,
          params: { method: 'GET', url: 'http://x', headers: { 'X-Api-Key': '[Redacted]' } },
        },
      ],
    });
    expect(put.statusCode).toBe(400);
    expect(errorOf(put.body).details?.[0]?.path).toBe('body.nodes.0.params.headers.X-Api-Key');
  });

  it('REQ-045: the trace redacts credential headers in resolved input and in the snapshot', async () => {
    await send('POST', '/workflows', definition('wf_red_6'));
    await send('POST', '/workflows/wf_red_6/publish');
    const trig = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_red_6',
      headers: { ...JSON_TYPE, 'x-relay-secret': SECRET },
      payload: '{}',
    });
    const { run_id } = TriggerResponse.parse(JSON.parse(trig.body));
    const w = worker(h.db);
    // A row written without the worker's redaction (an old row, or a bug): the read still hides it.
    await w.step(await w.claim(run_id), {
      stepSeq: 1,
      nodeId: 'call',
      nodeType: 'http_request',
      status: 'succeeded',
      attempt: 1,
      resolvedInput: {
        method: 'POST',
        url: 'http://mock-world:9000/orders',
        headers: { authorization: TOKEN_HEADER, 'x-relay-secret': SECRET, 'x-trace': 'keep-me' },
      },
      output: { status: 200 },
    });
    const res = await send('GET', `/runs/${run_id}`);
    const run = Run.parse(JSON.parse(res.body));
    expect(run.steps[0]?.input).toMatchObject({
      headers: {
        authorization: '[Redacted]',
        'x-relay-secret': '[Redacted]',
        'x-trace': 'keep-me',
      },
    });
    expect(run.definition.trigger.secret).toBe('[Redacted]');
    expect(res.body).not.toContain('upstream-token-xyz');
    expect(res.body).not.toContain(SECRET);
  });
});
