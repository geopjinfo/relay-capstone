import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-286: the agent node publishes only with RELAY_AGENT_NODE on, beside the extension catalog.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let agentOn: ApiHarness;
let flagOff: ApiHarness;

beforeAll(async () => {
  [agentOn, flagOff] = await Promise.all([
    startApi({
      env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', RELAY_AGENT_NODE: 'true' },
    }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' } }),
  ]);
});
afterAll(async () => {
  await Promise.all([agentOn.close(), flagOff.close()]);
});

function def(id: string): Record<string, unknown> {
  return {
    id,
    name: `Agent ${id}`,
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Look up {{trigger.body.order_id}}',
          output_schema: {
            type: 'object',
            properties: { total: { type: 'number' } },
            required: ['total'],
          },
          tools: {
            lookup_order: {
              description: 'Reads an order.',
              input_schema: {
                type: 'object',
                properties: { order_id: { type: 'string' } },
                required: ['order_id'],
                additionalProperties: false,
              },
              request: { method: 'GET', url: 'http://localhost:9210/orders' },
            },
          },
        },
        next: null,
      },
    ],
  };
}

const post = (h: ApiHarness, url: string, payload?: unknown) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

describe('REQ-286: agent node publish', () => {
  it('REQ-286: production refuses an agent node at publish unless RELAY_AGENT_NODE is on', async () => {
    expect((await post(flagOff, '/workflows', def('wf_agent_off'))).statusCode).toBe(201);
    const refused = await post(flagOff, '/workflows/wf_agent_off/publish');
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorOf(refused.body)).toMatchObject({
      code: 'invalid_node_type',
      details: [{ code: 'invalid_node_type', path: 'nodes.0.type' }],
    });
    expect((await post(agentOn, '/workflows', def('wf_agent_on'))).statusCode).toBe(201);
    const published = await post(agentOn, '/workflows/wf_agent_on/publish');
    expect(published.statusCode, published.body).toBe(200);
  });
});
