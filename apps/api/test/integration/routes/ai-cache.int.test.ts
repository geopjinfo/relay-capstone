import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, Workflow } from '@relay/contract';
import { loadApiConfig } from '../../../src/config.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
const GATEWAY = {
  RELAY_PROFILE: 'production',
  RELAY_AI_GATEWAY: 'true',
  AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
  AI_GATEWAY_ADMIN_TOKEN: 'gateway-admin-placeholder-token-for-tests-only',
};

let cached: ApiHarness;
let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [cached, prod, graded] = await Promise.all([
    startApi({ env: { ...GATEWAY, RELAY_AI_CACHE: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([cached.close(), prod.close(), graded.close()]);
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

describe('exact-match cache opt-in on workflow definitions (REQ-422 part one)', () => {
  it('REQ-422: with RELAY_AI_CACHE on, a workflow with ai_cache is stored and publishes', async () => {
    const made = await post(cached, '/workflows', definition('wf_cache_ok', { ai_cache: true }));
    expect(made.statusCode).toBe(201);
    expect(Workflow.parse(made.json()).definition.ai_cache).toBe(true);
    expect((await post(cached, '/workflows/wf_cache_ok/publish', {})).statusCode).toBe(200);
  });

  it('REQ-422: production with RELAY_AI_CACHE off refuses ai_cache at publish', async () => {
    expect(
      (await post(prod, '/workflows', definition('wf_cache_off', { ai_cache: true }))).statusCode,
    ).toBe(201);
    const res = await post(prod, '/workflows/wf_cache_off/publish', {});
    expect(res.statusCode).toBe(422);
    expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_ai_cache');
  });

  it('REQ-422: graded refuses ai_cache as v1 refused an unknown key, and its document leaves it out', async () => {
    const res = await post(graded, '/workflows', definition('wf_cache_graded', { ai_cache: true }));
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(res.json()).error).toMatchObject({
      code: 'invalid_request',
      details: [{ path: 'body.ai_cache' }],
    });
    expect((await post(graded, '/workflows', definition('wf_cache_graded_edit'))).statusCode).toBe(
      201,
    );
    const edit = await graded.app.inject({
      method: 'PUT',
      url: '/workflows/wf_cache_graded_edit',
      headers: JSON_HEADERS,
      payload: JSON.stringify(definition('wf_cache_graded_edit', { ai_cache: true })),
    });
    expect(edit.statusCode).toBe(400);
    expect(ErrorBody.parse(edit.json()).error).toMatchObject({
      code: 'invalid_request',
      details: [{ path: 'body.ai_cache' }],
    });
    const doc = JSON.stringify(
      (await graded.app.inject({ method: 'GET', url: '/docs/json' })).json(),
    );
    expect(doc).not.toContain('ai_cache');
  });

  it('REQ-422: the api refuses to start with RELAY_AI_CACHE on and the gateway off', () => {
    expect(() =>
      loadApiConfig({
        NODE_ENV: 'test',
        RELAY_PROFILE: 'production',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_DEMO_TOKEN: 't'.repeat(43),
        RELAY_AI_CACHE: 'true',
      }),
    ).toThrow(/RELAY_AI_CACHE: needs RELAY_AI_GATEWAY=true/);
  });
});
