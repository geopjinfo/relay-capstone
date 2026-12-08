import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { createMockEmbedder } from '@relay/engine';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-475 part three, D-1665: a retrieve step publishes only with RELAY_KNOWLEDGE_BASE on and only
// when the base it names exists in the workspace.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let kbOn: ApiHarness;
let flagOff: ApiHarness;

beforeAll(async () => {
  [kbOn, flagOff] = await Promise.all([
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', RELAY_KNOWLEDGE_BASE: 'true' },
      embedder: createMockEmbedder(),
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([kbOn.close(), flagOff.close()]);
});

const def = (id: string, kb: string): Record<string, unknown> => ({
  id,
  name: `Retrieve ${id}`,
  trigger: { type: 'manual' },
  entry: 'find',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'find',
      type: 'retrieve',
      params: { knowledge_base: kb, query: '{{trigger.body.question}}', top_k: 3 },
      next: null,
    },
  ],
});

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

describe('retrieve publish (REQ-475)', () => {
  it('REQ-475: publish refuses a base the workspace does not have with 422 invalid_knowledge_base, then takes it once it exists', async () => {
    expect((await post(kbOn, '/workflows', def('wf_kb_find', 'faq'))).statusCode).toBe(201);
    const refused = await post(kbOn, '/workflows/wf_kb_find/publish');
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorOf(refused.body)).toMatchObject({
      code: 'invalid_knowledge_base',
      details: [{ code: 'invalid_knowledge_base', path: 'nodes.0.params.knowledge_base' }],
    });
    expect((await post(kbOn, '/knowledge-bases', { name: 'faq' })).statusCode).toBe(201);
    const published = await post(kbOn, '/workflows/wf_kb_find/publish');
    expect(published.statusCode, published.body).toBe(200);
  });

  it('REQ-475: with the flag off the step is unknown, and the catalog does not list it', async () => {
    expect((await post(flagOff, '/workflows', def('wf_kb_off', 'faq'))).statusCode).toBe(201);
    const refused = await post(flagOff, '/workflows/wf_kb_off/publish');
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorOf(refused.body).code).toBe('invalid_node_type');
    const catalog = await flagOff.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(catalog.body).not.toContain('"retrieve"');
    const listed = await kbOn.app.inject({ method: 'GET', url: '/catalog', headers: AUTH });
    expect(listed.body).toContain('"retrieve"');
  });
});
