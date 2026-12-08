import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CaptureReceipt,
  ErrorBody,
  Sample,
  SampleCapture,
  SampleCaptureOpened,
  SampleList,
} from '@relay/contract';
import { createLogger } from '../../../src/observability/logger.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const PUBLIC_JSON = { 'content-type': 'application/json' };
const ENV = { RELAY_PROFILE: 'production', RELAY_SAMPLE_CAPTURE: 'true' };

const logLines: string[] = [];
let h: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
let limited: ApiHarness;
beforeAll(async () => {
  [h, off, graded, limited] = await Promise.all([
    startApi({
      env: ENV,
      logger: createLogger({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
    startApi({ env: { ...ENV, RELAY_RATE_HOOK_IP: '2' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([h.close(), off.close(), graded.close(), limited.close()]);
});

let ip = 0;
/** A fresh documentation address per call, so tests don't share the per-address bucket. */
const nextIp = (): string => `192.0.2.${String((ip += 1))}`;

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Capture ${id}`,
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

const call = (api: ApiHarness, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  api.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

async function workflow(api: ApiHarness, id: string): Promise<void> {
  expect((await call(api, 'POST', '/workflows', def(id))).statusCode).toBe(201);
}

async function open(
  api: ApiHarness,
  id: string,
  name = 'From the shop',
): Promise<SampleCaptureOpened> {
  const res = await call(api, 'POST', `/workflows/${id}/sample-captures`, { name });
  expect(res.statusCode).toBe(201);
  expect(res.headers['cache-control']).toBe('no-store');
  return SampleCaptureOpened.parse(JSON.parse(res.body));
}

const send = (api: ApiHarness, path: string, body: unknown, from = nextIp()) =>
  api.app.inject({
    method: 'POST',
    url: path,
    remoteAddress: from,
    headers: PUBLIC_JSON,
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });

const status = async (api: ApiHarness, id: string, captureId: string) =>
  SampleCapture.parse(
    JSON.parse((await call(api, 'GET', `/workflows/${id}/sample-captures/${captureId}`)).body),
  );
const samples = async (api: ApiHarness, id: string) =>
  SampleList.parse(JSON.parse((await call(api, 'GET', `/workflows/${id}/samples`)).body)).samples;
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

describe('sample capture sessions (REQ-336)', () => {
  it('REQ-336: opening a session returns a 256-bit token once, for ten minutes, and stores only its hash', async () => {
    await workflow(h, 'wf_cap_open');
    const opened = await open(h, 'wf_cap_open');
    expect(opened.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(opened.token, 'base64url')).toHaveLength(32);
    expect(opened.path).toBe(`/capture/${opened.token}`);
    expect(opened).toMatchObject({ status: 'waiting', sample_id: null, name: 'From the shop' });
    const minutes = (Date.parse(opened.expires_at) - Date.parse(opened.created_at)) / 60_000;
    expect(Math.round(minutes)).toBe(10);
    const rows = await h.tdb.pool.query<{ token_hash: Buffer }>(
      'SELECT token_hash FROM sample_captures WHERE id = $1',
      [opened.id],
    );
    expect(rows.rows[0]?.token_hash).toEqual(createHash('sha256').update(opened.token).digest());
    const dump = await h.tdb.pool.query<{ t: string }>(
      'SELECT row_to_json(c)::text AS t FROM sample_captures c WHERE id = $1',
      [opened.id],
    );
    expect(dump.rows[0]?.t).not.toContain(opened.token);
    // The status read never shows the token again.
    expect(JSON.stringify(await status(h, 'wf_cap_open', opened.id))).not.toContain(opened.token);
  });

  it('REQ-336: the one request becomes a trigger sample, marked personal data, and starts no run', async () => {
    await workflow(h, 'wf_cap_take');
    const opened = await open(h, 'wf_cap_take', 'Real order');
    const body = { order_id: 'ord_7', items: [{ sku: 'a', qty: 2 }] };
    const res = await send(h, opened.path, body);
    expect(res.statusCode).toBe(202);
    expect(CaptureReceipt.parse(JSON.parse(res.body))).toEqual({ captured: true });
    expect(res.headers['cache-control']).toBe('no-store');
    // The sender learns nothing about the workflow.
    expect(res.body).not.toContain('wf_cap_take');
    const after = await status(h, 'wf_cap_take', opened.id);
    expect(after.status).toBe('captured');
    const [sample] = await samples(h, 'wf_cap_take');
    expect(sample).toMatchObject({
      id: after.sample_id,
      kind: 'trigger',
      name: 'Real order',
      contains_personal_data: true,
      created_by: after.created_by,
    });
    const full = Sample.parse(
      JSON.parse(
        (await call(h, 'GET', `/workflows/wf_cap_take/samples/${String(after.sample_id)}`)).body,
      ),
    );
    expect(full.data).toEqual(body);
    const runs = await h.tdb.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM runs WHERE workflow_id = $1',
      ['wf_cap_take'],
    );
    expect(runs.rows[0]?.n).toBe(0);
  });

  it('REQ-336: a token works once; spent, unknown and malformed ones get the same 404', async () => {
    await workflow(h, 'wf_cap_once');
    const opened = await open(h, 'wf_cap_once');
    expect((await send(h, opened.path, { n: 1 })).statusCode).toBe(202);
    const again = await send(h, opened.path, { n: 2 });
    const unknown = await send(h, `/capture/${'A'.repeat(43)}`, { n: 3 });
    const malformed = await send(h, '/capture/not-a-token', { n: 4 });
    for (const res of [again, unknown, malformed]) {
      expect(res.statusCode).toBe(404);
      expect(errorOf(res.body)).toEqual({
        code: 'not_found',
        message: 'No capture session is waiting at this address',
      });
    }
    expect(await samples(h, 'wf_cap_once')).toHaveLength(1);
  });

  it('REQ-336: of two requests at once, exactly one is kept', async () => {
    await workflow(h, 'wf_cap_race');
    const opened = await open(h, 'wf_cap_race');
    const codes = (await Promise.all([1, 2, 3, 4].map((n) => send(h, opened.path, { n })))).map(
      (r) => r.statusCode,
    );
    expect(codes.sort()).toEqual([202, 404, 404, 404]);
    expect(await samples(h, 'wf_cap_race')).toHaveLength(1);
  });

  it('REQ-336: after ten minutes the address is refused and the session reads expired', async () => {
    await workflow(h, 'wf_cap_late');
    const opened = await open(h, 'wf_cap_late');
    await h.tdb.pool.query(
      `UPDATE sample_captures SET created_at = now() - interval '11 minutes',
         expires_at = now() - interval '1 minute' WHERE id = $1`,
      [opened.id],
    );
    expect((await send(h, opened.path, { late: true })).statusCode).toBe(404);
    expect((await status(h, 'wf_cap_late', opened.id)).status).toBe('expired');
    expect(await samples(h, 'wf_cap_late')).toHaveLength(0);
  });

  it('REQ-336: a session is deleted a day after it expires, when the workflow opens its next one', async () => {
    await workflow(h, 'wf_cap_sweep');
    const old = await open(h, 'wf_cap_sweep');
    const recent = await open(h, 'wf_cap_sweep');
    const age = (id: string, hours: number) =>
      h.tdb.pool.query(
        `UPDATE sample_captures SET created_at = now() - make_interval(hours => $2 + 1),
           expires_at = now() - make_interval(hours => $2) WHERE id = $1`,
        [id, hours],
      );
    await age(old.id, 25);
    await age(recent.id, 23);
    await open(h, 'wf_cap_sweep');
    const left = await h.tdb.pool.query<{ id: string }>(
      'SELECT id FROM sample_captures WHERE workflow_id = $1 ORDER BY created_at',
      ['wf_cap_sweep'],
    );
    expect(left.rows.map((r) => r.id)).not.toContain(old.id);
    expect(left.rows.map((r) => r.id)).toContain(recent.id);
    expect(left.rows).toHaveLength(2);
    expect(
      (await call(h, 'GET', `/workflows/wf_cap_sweep/sample-captures/${old.id}`)).statusCode,
    ).toBe(404);
  });

  it('REQ-336: the production document names no credential for the capture address', async () => {
    // The committed document, which openapi-production.int.test.ts keeps equal to the generated one.
    const file = new URL('../../../openapi.production.json', import.meta.url);
    const doc = z
      .object({
        paths: z.record(z.string(), z.record(z.string(), z.object({ security: z.unknown() }))),
      })
      .parse(JSON.parse(await readFile(file, 'utf8')));
    expect(doc.paths['/capture/{token}']?.['post']?.security).toEqual([]);
  });

  it('REQ-336: a refused body spends nothing, so the address still takes a good one', async () => {
    await workflow(h, 'wf_cap_body');
    const opened = await open(h, 'wf_cap_body');
    expect((await send(h, opened.path, [1, 2])).statusCode).toBe(400);
    expect((await send(h, opened.path, '{"broken"')).statusCode).toBe(400);
    const big = { text: 'x'.repeat(260 * 1_024) };
    expect((await send(h, opened.path, big)).statusCode).toBe(400);
    const huge = { text: 'x'.repeat(400 * 1_024) };
    expect((await send(h, opened.path, huge)).statusCode).toBe(413);
    expect((await status(h, 'wf_cap_body', opened.id)).status).toBe('waiting');
    expect((await send(h, opened.path, { ok: true })).statusCode).toBe(202);
  });

  it('REQ-336: a full workflow refuses the sample with 409 and keeps the address open', async () => {
    await workflow(h, 'wf_cap_full');
    await h.tdb.pool.query(
      `INSERT INTO workflow_samples (workspace_id, workflow_id, id, kind, name, data, expires_at)
       SELECT 'ws_default', 'wf_cap_full', 'smp_full' || g, 'trigger', 'n' || g, '{}',
              now() + interval '1 day'
       FROM generate_series(1, 50) g`,
    );
    const opened = await open(h, 'wf_cap_full');
    const res = await send(h, opened.path, { n: 1 });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('sample_limit_reached');
    expect((await status(h, 'wf_cap_full', opened.id)).status).toBe('waiting');
  });

  it('REQ-336: the token never reaches a log line; the request line shows the route', async () => {
    await workflow(h, 'wf_cap_logs');
    const opened = await open(h, 'wf_cap_logs');
    const before = logLines.length;
    await send(h, opened.path, { secret_value: 'kept out of logs' });
    await send(h, opened.path, { again: true });
    await send(h, `${opened.path}?x=1`, { query: true });
    const lines = logLines.slice(before).join('\n');
    expect(lines).toContain('/capture/[Redacted]');
    expect(lines).not.toContain(opened.token);
    expect(lines).not.toContain('kept out of logs');
    expect(logLines.join('\n')).not.toContain(opened.token);
  });

  it('REQ-336: requests to capture addresses share the per-address limit of /hooks', async () => {
    await workflow(limited, 'wf_cap_limit');
    const from = nextIp();
    const opened = await open(limited, 'wf_cap_limit');
    const codes = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await send(limited, `/capture/${'B'.repeat(43)}`, { i }, from)).statusCode);
    }
    expect(codes).toEqual([404, 404, 429]);
    // Another address still gets through.
    expect((await send(limited, opened.path, { ok: true })).statusCode).toBe(202);
  });

  it('REQ-336: off by default, and absent from graded, so /hooks and the graded api are unchanged', async () => {
    for (const api of [off, graded]) {
      expect((await send(api, `/capture/${'C'.repeat(43)}`, { n: 1 })).statusCode).toBe(404);
    }
    await workflow(off, 'wf_cap_off');
    const res = await call(off, 'POST', '/workflows/wf_cap_off/sample-captures', { name: 'x' });
    expect(res.statusCode).toBe(404);
  });

  it('REQ-336: an unknown workflow or capture is 404', async () => {
    expect(
      (await call(h, 'POST', '/workflows/wf_cap_none/sample-captures', { name: 'x' })).statusCode,
    ).toBe(404);
    await workflow(h, 'wf_cap_ids');
    expect(
      (await call(h, 'GET', '/workflows/wf_cap_ids/sample-captures/cap_nope')).statusCode,
    ).toBe(404);
  });
});
