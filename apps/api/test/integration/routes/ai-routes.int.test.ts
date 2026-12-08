import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

let routed: ApiHarness;
let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [routed, prod, graded] = await Promise.all([
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
        AI_GATEWAY_ADMIN_TOKEN: 'gateway-admin-placeholder-token-for-tests-only',
      },
    }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([routed.close(), prod.close(), graded.close()]);
});

const post = (h: ApiHarness, url: string, payload: unknown) =>
  h.app.inject({ method: 'POST', url, headers: JSON_HEADERS, payload: JSON.stringify(payload) });

const schema = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};

const definition = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'triage',
  limits: { max_steps: 5 },
  nodes: [
    { id: 'triage', type: 'ai', params: { prompt: 'Sort it', output_schema: schema }, next: null },
  ],
  ...extra,
});

describe('AI routes on workflow definitions (REQ-416 part three)', () => {
  it('REQ-416: with provider connections on, a routed workflow is stored and publishes', async () => {
    const def = definition('wf_routes_ok', { ai_routes: { triage: 'smart' } });
    const made = await post(routed, '/workflows', def);
    expect(made.statusCode).toBe(201);
    expect(Workflow.parse(made.json()).definition.ai_routes).toEqual({ triage: 'smart' });
    expect((await post(routed, '/workflows/wf_routes_ok/publish', {})).statusCode).toBe(200);
  });

  it('REQ-416: publish refuses a route on a node that is not an ai step, or a bad route name, with 422', async () => {
    const cases = [
      ['wf_routes_bad_name', { triage: 'Not A Name' }],
      ['wf_routes_ghost', { ghost: 'smart' }],
    ] as const;
    for (const [id, routes] of cases) {
      expect(
        (await post(routed, '/workflows', definition(id, { ai_routes: routes }))).statusCode,
      ).toBe(201);
      const res = await post(routed, `/workflows/${id}/publish`, {});
      expect(res.statusCode).toBe(422);
      expect(ErrorBody.parse(res.json()).error).toMatchObject({
        code: 'invalid_ai_routes',
        details: [{ code: 'invalid_ai_routes' }],
      });
    }
    // A node that exists but isn't an ai step is refused the same way.
    const withNotify = {
      ...definition('wf_routes_notify'),
      nodes: [
        {
          id: 'triage',
          type: 'ai',
          params: { prompt: 'Sort it', output_schema: schema },
          next: 'tell',
        },
        {
          id: 'tell',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'hi' },
          next: null,
        },
      ],
      ai_routes: { tell: 'smart' },
    };
    expect((await post(routed, '/workflows', withNotify)).statusCode).toBe(201);
    const res = await post(routed, '/workflows/wf_routes_notify/publish', {});
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_ai_routes');
  });

  it('REQ-338: the plain simulate route takes a routed definition as publish does, and refuses it where publish would', async () => {
    const body = (id: string) => ({
      definition: definition(id, { ai_routes: { triage: 'smart' } }),
      trigger: { body: {} },
      ai: { triage: { answer: { category: 'refund' } } },
    });
    const ok = await post(routed, '/sandbox/simulate', body('wf_routes_sim'));
    expect(ok.statusCode, ok.body).toBe(200);
    const end = ok.body
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
      .at(-1);
    expect(end).toMatchObject({ type: 'end', status: 'succeeded' });
    const off = await post(prod, '/sandbox/simulate', body('wf_routes_sim_off'));
    expect(off.statusCode).toBe(422);
    expect(ErrorBody.parse(off.json()).error.code).toBe('invalid_ai_routes');
  });

  it('REQ-416: production without provider connections refuses ai_routes at publish', async () => {
    const def = definition('wf_routes_off', { ai_routes: { triage: 'smart' } });
    expect((await post(prod, '/workflows', def)).statusCode).toBe(201);
    const res = await post(prod, '/workflows/wf_routes_off/publish', {});
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_ai_routes');
  });

  it('REQ-416: graded refuses an ai_routes block on create and edit as v1 refused an unknown key, and its document leaves it out', async () => {
    const res = await post(
      graded,
      '/workflows',
      definition('wf_routes_graded', { ai_routes: { triage: 'smart' } }),
    );
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(res.json()).error).toMatchObject({
      code: 'invalid_request',
      details: [{ path: 'body.ai_routes' }],
    });
    expect((await post(graded, '/workflows', definition('wf_routes_graded_edit'))).statusCode).toBe(
      201,
    );
    const edit = await graded.app.inject({
      method: 'PUT',
      url: '/workflows/wf_routes_graded_edit',
      headers: JSON_HEADERS,
      payload: JSON.stringify(
        definition('wf_routes_graded_edit', { ai_routes: { triage: 'smart' } }),
      ),
    });
    expect(edit.statusCode).toBe(400);
    expect(ErrorBody.parse(edit.json()).error).toMatchObject({
      code: 'invalid_request',
      details: [{ path: 'body.ai_routes' }],
    });
    const doc = JSON.stringify(
      (await graded.app.inject({ method: 'GET', url: '/docs/json' })).json(),
    );
    expect(doc).not.toContain('invalid_ai_routes');
    expect(doc).not.toContain('ai_routes');
  });
});
