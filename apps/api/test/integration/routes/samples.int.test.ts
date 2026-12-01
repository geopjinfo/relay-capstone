import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { ErrorBody, Sample, SampleList, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Samples ${id}`,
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
  };
}

const call = (
  h: ApiHarness,
  method: 'GET' | 'PUT' | 'POST' | 'DELETE',
  url: string,
  payload?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function create(h: ApiHarness, id: string): Promise<void> {
  expect((await call(h, 'POST', '/workflows', def(id))).statusCode).toBe(201);
}
const addSample = (h: ApiHarness, id: string, body: Record<string, unknown>) =>
  call(h, 'POST', `/workflows/${id}/samples`, body);
const list = async (h: ApiHarness, id: string) =>
  SampleList.parse(JSON.parse((await call(h, 'GET', `/workflows/${id}/samples`)).body)).samples;
const errorCode = (body: string): string => ErrorBody.parse(JSON.parse(body)).error.code;

describe('builder samples and pins', () => {
  it('REQ-334: a named trigger sample is added, read, replaced and deleted, with a 30-day TTL', async () => {
    await create(prod, 'wf_s_crud');
    const res = await addSample(prod, 'wf_s_crud', {
      name: 'Refund – speaker',
      data: { order_id: 'ord_1', text: 'broken speaker' },
    });
    expect(res.statusCode).toBe(201);
    const made = Sample.parse(JSON.parse(res.body));
    expect(made).toMatchObject({
      kind: 'trigger',
      node_id: null,
      name: 'Refund – speaker',
      contains_personal_data: true,
      source_run_id: null,
    });
    expect(made.id).toMatch(/^smp_[0-9a-f]{24}$/);
    const days = (Date.parse(made.expires_at) - Date.parse(made.updated_at)) / 86_400_000;
    expect(Math.round(days)).toBe(30);

    expect(await list(prod, 'wf_s_crud')).toEqual([
      expect.objectContaining({ id: made.id, name: 'Refund – speaker' }),
    ]);
    expect(JSON.stringify(await list(prod, 'wf_s_crud'))).not.toContain('broken speaker');
    const one = await call(prod, 'GET', `/workflows/wf_s_crud/samples/${made.id}`);
    expect(Sample.parse(JSON.parse(one.body)).data).toEqual({
      order_id: 'ord_1',
      text: 'broken speaker',
    });

    const put = await call(prod, 'PUT', `/workflows/wf_s_crud/samples/${made.id}`, {
      name: 'Refund',
      data: { order_id: 'ord_2' },
      contains_personal_data: false,
    });
    expect(Sample.parse(JSON.parse(put.body))).toMatchObject({
      name: 'Refund',
      data: { order_id: 'ord_2' },
      contains_personal_data: false,
    });
    expect((await call(prod, 'DELETE', `/workflows/wf_s_crud/samples/${made.id}`)).statusCode).toBe(
      204,
    );
    expect((await call(prod, 'GET', `/workflows/wf_s_crud/samples/${made.id}`)).statusCode).toBe(
      404,
    );
  });

  it('REQ-334: a step has one pin, which a second PUT replaces', async () => {
    await create(prod, 'wf_s_pin');
    const first = await call(prod, 'PUT', '/workflows/wf_s_pin/pins/say', {
      data: { delivered: true },
    });
    expect(first.statusCode).toBe(200);
    const pin = Sample.parse(JSON.parse(first.body));
    expect(pin).toMatchObject({ kind: 'pin', node_id: 'say', data: { delivered: true } });
    const second = Sample.parse(
      JSON.parse(
        (await call(prod, 'PUT', '/workflows/wf_s_pin/pins/say', { data: { delivered: false } }))
          .body,
      ),
    );
    expect(second).toMatchObject({ id: pin.id, data: { delivered: false } });
    expect((await list(prod, 'wf_s_pin')).map((s) => s.kind)).toEqual(['pin']);
    // A pin isn't edited as a trigger sample.
    const asSample = await call(prod, 'PUT', `/workflows/wf_s_pin/samples/${pin.id}`, {
      name: 'x',
      data: {},
      contains_personal_data: false,
    });
    expect(asSample.statusCode).toBe(404);
    expect((await call(prod, 'DELETE', '/workflows/wf_s_pin/pins/say')).statusCode).toBe(204);
    expect((await call(prod, 'DELETE', '/workflows/wf_s_pin/pins/say')).statusCode).toBe(404);
  });

  it('REQ-334: a sample copied from a past run must name a run of this workflow and is personal data', async () => {
    await create(prod, 'wf_s_run');
    await create(prod, 'wf_s_run_other');
    for (const id of ['wf_s_run', 'wf_s_run_other']) {
      expect((await call(prod, 'POST', `/workflows/${id}/publish`, {})).statusCode).toBe(200);
    }
    const trigger = async (id: string) =>
      TriggerResponse.parse(
        JSON.parse(
          (await call(prod, 'POST', `/workflows/${id}/trigger`, { input: { who: 'ann' } })).body,
        ),
      ).run_id;
    const mine = await trigger('wf_s_run');
    const theirs = await trigger('wf_s_run_other');

    const copied = await addSample(prod, 'wf_s_run', {
      name: 'From a run',
      data: { who: 'ann' },
      contains_personal_data: false,
      source_run_id: mine,
    });
    expect(copied.statusCode).toBe(201);
    expect(Sample.parse(JSON.parse(copied.body))).toMatchObject({
      source_run_id: mine,
      contains_personal_data: true,
    });
    for (const runId of [theirs, 'run_missing']) {
      const bad = await addSample(prod, 'wf_s_run', {
        name: 'x',
        data: {},
        source_run_id: runId,
      });
      expect(bad.statusCode).toBe(400);
      expect(errorCode(bad.body)).toBe('invalid_request');
    }
  });

  it('REQ-334: expired samples are gone from reads and purged on the next write', async () => {
    await create(prod, 'wf_s_ttl');
    const made = Sample.parse(
      JSON.parse((await addSample(prod, 'wf_s_ttl', { name: 'old', data: { a: 1 } })).body),
    );
    await sql`UPDATE workflow_samples SET expires_at = now() - interval '1 second'
              WHERE id = ${made.id}`.execute(prod.db);
    expect(await list(prod, 'wf_s_ttl')).toEqual([]);
    expect((await call(prod, 'GET', `/workflows/wf_s_ttl/samples/${made.id}`)).statusCode).toBe(
      404,
    );
    expect((await addSample(prod, 'wf_s_ttl', { name: 'new', data: {} })).statusCode).toBe(201);
    const left = await sql<{ n: string }>`
      SELECT count(*) AS n FROM workflow_samples WHERE id = ${made.id}`.execute(prod.db);
    expect(left.rows[0]?.n).toBe('0');
  });

  it('REQ-334: a workflow holds at most 50 live samples and pins', async () => {
    await create(prod, 'wf_s_cap');
    await sql`INSERT INTO workflow_samples (workspace_id, workflow_id, id, kind, name, data, expires_at)
              SELECT 'ws_default', 'wf_s_cap', 'smp_cap' || i, 'trigger', 'n' || i, '{}',
                     now() + interval '1 day'
              FROM generate_series(1, 50) AS i`.execute(prod.db);
    const over = await addSample(prod, 'wf_s_cap', { name: 'one more', data: {} });
    expect(over.statusCode).toBe(409);
    expect(errorCode(over.body)).toBe('sample_limit_reached');
    const pin = await call(prod, 'PUT', '/workflows/wf_s_cap/pins/say', { data: {} });
    expect(errorCode(pin.body)).toBe('sample_limit_reached');
  });

  it('REQ-334: names and data are bounded, and data must be an object', async () => {
    await create(prod, 'wf_s_bad');
    const refused = [
      await addSample(prod, 'wf_s_bad', { name: ' ', data: {} }),
      await addSample(prod, 'wf_s_bad', { name: 'x'.repeat(121), data: {} }),
      await addSample(prod, 'wf_s_bad', { name: 'x', data: [1] }),
      await addSample(prod, 'wf_s_bad', { name: 'x', data: {}, kind: 'pin' }),
      await addSample(prod, 'wf_s_bad', { name: 'x', data: { big: 'x'.repeat(270_000) } }),
    ];
    for (const res of refused) {
      expect(res.statusCode).toBe(400);
      expect(errorCode(res.body)).toBe('invalid_request');
    }
    const tooBig = await addSample(prod, 'wf_s_bad', {
      name: 'x',
      data: { big: 'x'.repeat(340_000) },
    });
    expect(tooBig.statusCode).toBe(413);
  });

  it('REQ-334: unknown workflows are 404, and the graded profile has no sample routes', async () => {
    expect((await call(prod, 'GET', '/workflows/wf_s_none/samples')).statusCode).toBe(404);
    expect((await addSample(prod, 'wf_s_none', { name: 'x', data: {} })).statusCode).toBe(404);
    expect(
      (await call(prod, 'PUT', '/workflows/wf_s_none/pins/say', { data: {} })).statusCode,
    ).toBe(404);
    await create(graded, 'wf_s_graded');
    expect((await call(graded, 'GET', '/workflows/wf_s_graded/samples')).statusCode).toBe(404);
    expect(
      (await call(graded, 'PUT', '/workflows/wf_s_graded/pins/say', { data: {} })).statusCode,
    ).toBe(404);
  });
});
