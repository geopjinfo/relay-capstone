import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let ext: ApiHarness;
let plain: ApiHarness;
beforeAll(async () => {
  [ext, plain] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([ext.close(), plain.close()]);
});

/** A second api on ext's database with the flag off, as after turning the extension off. */
async function extOff(): Promise<ApiHarness> {
  return startApi({ env: { RELAY_PROFILE: 'production' }, database: ext.tdb });
}

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: payload === undefined ? AUTH : JSON_HEADERS,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const flow = (id: string) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'shape',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'shape',
      type: 'match_input',
      params: {
        value: '{{trigger.body}}',
        routing: {
          cases: [{ route: 'order', schema: { type: 'object', required: ['order_id'] } }],
          default: 'other',
        },
      },
      next: 'say',
    },
    {
      id: 'say',
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: '{{nodes.shape.output.route}}' },
      next: null,
    },
  ],
});

/** The `extension` field of a GET /catalog body, as JSON text. */
function extensionOf(body: string): string {
  const parsed: unknown = JSON.parse(body);
  const value =
    typeof parsed === 'object' && parsed !== null && 'extension' in parsed
      ? parsed.extension
      : undefined;
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

describe('match_input node (REQ-623)', () => {
  it('REQ-623: with RELAY_EXT_CATALOG on, a workflow with match_input publishes and its run needs ext_nodes', async () => {
    expect((await post(ext, '/workflows', flow('wf_route_ok'))).statusCode).toBe(201);
    const published = await post(ext, '/workflows/wf_route_ok/publish');
    expect(published.statusCode, published.body).toBe(200);
    const res = await post(ext, '/workflows/wf_route_ok/trigger', { input: { order_id: 'o_1' } });
    expect(res.statusCode).toBe(202);
    const runId = TriggerResponse.parse(JSON.parse(res.body)).run_id;
    const row = await sql<{ required_features: string[] }>`
      SELECT required_features FROM runs WHERE id = ${runId}`.execute(ext.db);
    expect(row.rows[0]?.required_features).toEqual(['ext_nodes']);
  });

  it('REQ-623: without the extension catalog, publish refuses match_input as an unknown node type', async () => {
    expect((await post(plain, '/workflows', flow('wf_route_off'))).statusCode).toBe(201);
    const res = await post(plain, '/workflows/wf_route_off/publish');
    expect(res.statusCode).toBe(422);
    const body = ErrorBody.parse(JSON.parse(res.body));
    expect(body.error.details?.map((d) => [d.code, d.path])).toEqual([
      ['invalid_node_type', 'nodes.0.type'],
    ]);
  });

  it('REQ-623: GET /catalog lists match_input in the extension catalog only when it is on', async () => {
    const on = await ext.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(on.statusCode).toBe(200);
    expect(extensionOf(on.body)).toContain('match_input');
    const off = await plain.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(extensionOf(off.body)).toBe('null');
  });
  it('REQ-623: with the extension turned off, a version that uses match_input is refused at trigger instead of queuing forever', async () => {
    expect((await post(ext, '/workflows', flow('wf_route_rollback'))).statusCode).toBe(201);
    expect((await post(ext, '/workflows/wf_route_rollback/publish')).statusCode).toBe(200);
    const off = await extOff();
    try {
      const res = await post(off, '/workflows/wf_route_rollback/trigger', { input: {} });
      expect(res.statusCode).toBe(409);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('node_type_unavailable');
      const runs = await sql<{ n: string }>`
        SELECT count(*) AS n FROM runs WHERE workflow_id = 'wf_route_rollback'`.execute(off.db);
      expect(Number(runs.rows[0]?.n)).toBe(0);
    } finally {
      await off.close();
    }
  });
});
