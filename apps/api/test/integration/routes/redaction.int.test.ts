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

  it.each([
    ['a node id that is not stored', { id: 'other' }],
    ['a changed URL', { params: { url: 'http://evil.example/steal' } }],
    ['a changed method', { params: { method: 'PUT' } }],
    ['a changed type', { type: 'notify' }],
  ])('REQ-045: [Redacted] on %s is a 400 naming the header path', async (_label, change) => {
    const id = `wf_red_dest_${String(_label.length)}`;
    await send('POST', '/workflows', definition(id));
    const read = Workflow.parse(JSON.parse((await send('GET', `/workflows/${id}`)).body));
    const node = read.definition.nodes[0];
    if (node === undefined) throw new Error('no node');
    const edited = {
      ...node,
      ...('id' in change ? { id: change.id } : {}),
      ...('type' in change ? { type: change.type } : {}),
      params: { ...node.params, ...('params' in change ? change.params : {}) },
    };
    const res = await send('PUT', `/workflows/${id}`, {
      ...read.definition,
      entry: edited.id,
      nodes: [edited],
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).details?.[0]?.path).toBe('body.nodes.0.params.headers.Authorization');
    expect(res.body).not.toContain('upstream-token-xyz');
    expect(await stored(id)).toMatchObject({
      nodes: [{ params: { url: 'http://mock-world:9000/orders' } }],
    });
  });

  it('REQ-045: [Redacted] on a header that is not a credential is a 400', async () => {
    await send('POST', '/workflows', definition('wf_red_7'));
    const def = definition('wf_red_7');
    const res = await send('PUT', '/workflows/wf_red_7', {
      ...def,
      nodes: [
        {
          id: 'call',
          type: 'http_request',
          next: null,
          params: {
            method: 'POST',
            url: 'http://mock-world:9000/orders',
            headers: { Authorization: TOKEN_HEADER, 'X-Trace': '[Redacted]' },
          },
        },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).details?.[0]?.path).toBe('body.nodes.0.params.headers.X-Trace');
  });

  it('REQ-045: a header name in another case keeps the stored value, and no write echoes it', async () => {
    await send('POST', '/workflows', definition('wf_red_8'));
    const def = definition('wf_red_8');
    const put = await send('PUT', '/workflows/wf_red_8', {
      ...def,
      nodes: [
        {
          id: 'call',
          type: 'http_request',
          next: null,
          params: {
            method: 'POST',
            url: 'http://mock-world:9000/orders',
            headers: { authorization: '[Redacted]' },
          },
        },
      ],
    });
    expect(put.statusCode).toBe(200);
    expect(await stored('wf_red_8')).toMatchObject({
      nodes: [{ params: { headers: { authorization: TOKEN_HEADER } } }],
    });
    const pub = await send('POST', '/workflows/wf_red_8/publish');
    expect(pub.statusCode).toBe(200);
    for (const res of [put, pub]) {
      expect(res.body).not.toContain('upstream-token-xyz');
      expect(res.body).not.toContain(SECRET);
    }
  });

  it('REQ-002: a create on a taken id is 409 even when it carries the placeholder', async () => {
    await send('POST', '/workflows', definition('wf_red_9'));
    const res = await send('POST', '/workflows', {
      ...definition('wf_red_9'),
      trigger: { type: 'webhook', secret: '[Redacted]' },
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('workflow_already_exists');
  });
});
