import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, RetryPolicy, RetryPolicyList } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const FULFIL = 'wf_slow_fulfillment';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const body = (version: number, extra: Record<string, unknown> = {}) => ({
  version,
  max_attempts: 3,
  base_ms: 500,
  cap_ms: 4_000,
  retry_on: ['upstream_timeout', 'upstream_http'],
  ...extra,
});

describe('retry policies (production, RELAY_RETRY_POLICIES)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_RETRY_POLICIES: 'true' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const put = (node: string, payload: unknown, workflow = FULFIL) =>
    h.app.inject({
      method: 'PUT',
      url: `/workflows/${workflow}/retry-policies/${node}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify(payload),
    });
  const list = async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: `/workflows/${FULFIL}/retry-policies`,
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(200);
    return RetryPolicyList.parse(JSON.parse(res.body)).policies;
  };

  it('REQ-584: appends versions, lists the newest per step and audits each write', async () => {
    const first = await put('create_shipment', body(0));
    expect(first.statusCode, first.body).toBe(200);
    expect(RetryPolicy.parse(JSON.parse(first.body))).toMatchObject({
      workflow_id: FULFIL,
      node_id: 'create_shipment',
      version: 1,
      max_attempts: 3,
      base_ms: 500,
      cap_ms: 4_000,
      retry_on: ['upstream_timeout', 'upstream_http'],
      // REQ-790: the demo token is named one way across version authors (D-2621).
      created_by: 'demo-token',
    });
    const second = await put('create_shipment', body(1, { max_attempts: 5, retry_on: [] }));
    expect(second.statusCode, second.body).toBe(200);
    expect(await put('confirm', body(0)).then((r) => r.statusCode)).toBe(200);

    expect((await list()).map((p) => [p.node_id, p.version, p.max_attempts, p.retry_on])).toEqual([
      ['confirm', 1, 3, ['upstream_timeout', 'upstream_http']],
      ['create_shipment', 2, 5, []],
    ]);
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['area', 'action', 'summary'])
      .where('action', '=', 'retry_policy_changed')
      .where('target_id', '=', FULFIL)
      .execute();
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({
      area: 'workflows',
      summary: { node_id: 'create_shipment', version: 1, max_attempts: 3 },
    });
  });

  it('REQ-584: a write that read an older version is a 409 and stores nothing', async () => {
    const res = await put('shipped_notice', body(0));
    expect(res.statusCode).toBe(200);
    const stale = await put('shipped_notice', body(0, { max_attempts: 9 }));
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body).code).toBe('revision_conflict');
    expect((await list()).find((p) => p.node_id === 'shipped_notice')?.max_attempts).toBe(3);
  });

  it('REQ-584: attempts, backoff and codes outside the fixed bounds are a 400', async () => {
    for (const bad of [
      { max_attempts: 11 },
      { max_attempts: 0 },
      { base_ms: 99 },
      { base_ms: 60_001, cap_ms: 900_000 },
      { cap_ms: 900_001 },
      { base_ms: 2_000, cap_ms: 1_000 },
      { retry_on: ['ai_output_invalid'] },
      { retry_on: ['upstream_http', 'upstream_http'] },
    ]) {
      const res = await put('create_shipment', body(2, bad));
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
  });

  it('REQ-584: the edges of every bound are accepted', async () => {
    let version = (await list()).find((p) => p.node_id === 'confirm')?.version ?? 0;
    for (const edge of [
      { max_attempts: 1, base_ms: 100, cap_ms: 100 },
      { max_attempts: 10, base_ms: 60_000, cap_ms: 900_000 },
    ]) {
      const res = await put('confirm', body(version, edge));
      expect(res.statusCode, res.body).toBe(200);
      version += 1;
    }
  });

  it('REQ-584: an unknown workflow, an unknown step or one that never calls out is a 404', async () => {
    expect((await put('create_shipment', body(0), 'wf_nope')).statusCode).toBe(404);
    const listMissing = await h.app.inject({
      method: 'GET',
      url: '/workflows/wf_nope/retry-policies',
      headers: AUTH,
    });
    expect(listMissing.statusCode).toBe(404);
    expect((await put('nope', body(0))).statusCode).toBe(404);
    const delay = await put('pack_delay', body(0));
    expect(delay.statusCode).toBe(404);
    expect(errorOf(delay.body).message).toContain('calls out');
  });
});

describe('retry policies off', () => {
  it('REQ-584: without the flag, and always under graded, the routes do not exist', async () => {
    for (const env of [{ RELAY_PROFILE: 'production' }, { RELAY_PROFILE: 'graded' }]) {
      const h = await startApi({ env });
      try {
        const res = await h.app.inject({
          method: 'GET',
          url: `/workflows/${FULFIL}/retry-policies`,
          headers: AUTH,
        });
        expect(res.statusCode, JSON.stringify(env)).toBe(404);
      } finally {
        await h.close();
      }
    }
  });
});
