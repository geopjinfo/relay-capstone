import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-765 part two: publish refuses an extension node type the org's plan leaves out, so the
// workflow fails at publish rather than at the step.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' } });
});
afterAll(async () => {
  await h.tdb.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
  await h.close();
});

const def = (id: string): Record<string, unknown> => ({
  id,
  name: `Plan ${id}`,
  trigger: { type: 'manual' },
  entry: 'note',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'note',
      type: 'notify',
      params: { channel: 'chat', to: '#t', message: 'x' },
      next: 'count',
    },
    {
      id: 'count',
      type: 'code',
      params: {
        language: 'javascript',
        source: 'return { total: 1 };',
        input: {},
        output_schema: { type: 'object' },
      },
      next: null,
    },
  ],
});

const post = (url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const setPlan = (limits: Record<string, unknown>) =>
  h.tdb.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [limits]);

describe('publish under the org plan (REQ-765)', () => {
  it("REQ-765: publish refuses a code step the org's plan leaves out, naming the node", async () => {
    await setPlan({ extension_nodes: ['send_email'] });
    expect((await post('/workflows', def('wf_plan_code'))).statusCode).toBe(201);
    const refused = await post('/workflows/wf_plan_code/publish');
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorOf(refused.body)).toMatchObject({
      code: 'invalid_node_type',
      message: "Node count is a code step, which is not part of this organization's plan",
      details: [{ code: 'invalid_node_type', path: 'nodes.1.type' }],
    });
    // The pack's notify step is never the plan's to leave out; listing code lets it publish.
    await setPlan({ extension_nodes: ['code'] });
    const published = await post('/workflows/wf_plan_code/publish');
    expect(published.statusCode, published.body).toBe(200);
  });

  it('REQ-765: a plan with no extension list, or no plan row, publishes as before', async () => {
    await setPlan({ code_step_time_ms: 100 });
    expect((await post('/workflows', def('wf_plan_free'))).statusCode).toBe(201);
    expect((await post('/workflows/wf_plan_free/publish')).statusCode).toBe(200);
    // A key the api's schema doesn't know doesn't block a publish; only the list is read.
    await setPlan({ some_later_key: true, extension_nodes: ['code'] });
    expect((await post('/workflows/wf_plan_free/publish')).statusCode).toBe(200);
    await h.tdb.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_default'`);
    try {
      expect((await post('/workflows/wf_plan_free/publish')).statusCode).toBe(200);
    } finally {
      await h.tdb.pool.query(
        `INSERT INTO org_plans (org_id, plan_key) VALUES ('org_default', 'unlimited')`,
      );
    }
  });
});
