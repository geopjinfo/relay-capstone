import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REDACTED } from '@relay/contract';
import { z } from 'zod';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// An agent tool's literal credential header is a secret like an http_request's (REQ-045, D-1656).
const TOKEN = 'Bearer tool-token-do-not-show';
const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi({
    env: { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true', RELAY_AGENT_NODE: 'true' },
  });
});
afterAll(async () => {
  await h.close();
});

function def(url: string, auth: string): Record<string, unknown> {
  return {
    id: 'wf_agent_secret',
    name: 'Agent with a token',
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
              request: {
                method: 'GET',
                url,
                headers: { Authorization: auth, 'X-Trace': 'kept' },
              },
            },
          },
        },
        next: null,
      },
    ],
  };
}

const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const Shown = z.object({ definition: z.record(z.string(), z.unknown()) });
const ToolHeaders = z.object({
  definition: z.object({
    nodes: z.tuple([
      z.object({
        params: z.object({
          tools: z.record(
            z.string(),
            z.object({ request: z.object({ headers: z.record(z.string(), z.string()) }) }),
          ),
        }),
      }),
    ]),
  }),
});

const toolHeaders = (body: unknown): unknown =>
  ToolHeaders.parse(body).definition.nodes[0].params.tools['lookup_order']?.request.headers;

// Edits are made on the JSON text, so the test sends back exactly what it read apart from the edit.
const edited = (definition: Record<string, unknown>, from: string, to: string): unknown =>
  JSON.parse(JSON.stringify(definition).replace(from, to));

describe('agent tool headers in responses (REQ-045, REQ-286)', () => {
  it('REQ-045: a tool credential header is redacted in the workflow, its versions and the diff, and a PUT of the redacted read keeps it', async () => {
    const url = 'http://localhost:9210/orders';
    expect((await send('POST', '/workflows', def(url, TOKEN))).statusCode).toBe(201);
    expect((await send('POST', '/workflows/wf_agent_secret/publish')).statusCode).toBe(200);

    const read = await send('GET', '/workflows/wf_agent_secret');
    expect(read.body).not.toContain('tool-token');
    const readBody: unknown = JSON.parse(read.body);
    expect(toolHeaders(readBody)).toEqual({ Authorization: REDACTED, 'X-Trace': 'kept' });

    // The read sent back as is keeps the stored token, and the tool gets a new header.
    const shown = Shown.parse(JSON.parse(read.body));
    const put = await send(
      'PUT',
      '/workflows/wf_agent_secret',
      edited(shown.definition, '"X-Trace":"kept"', '"X-Trace":"changed"'),
    );
    expect(put.statusCode, put.body).toBe(200);
    const stored = await h.db
      .selectFrom('workflows')
      .select('definition')
      .where('id', '=', 'wf_agent_secret')
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(stored.definition)).toContain(TOKEN);
    expect((await send('POST', '/workflows/wf_agent_secret/publish')).statusCode).toBe(200);

    const version = await send('GET', '/workflows/wf_agent_secret/versions/1');
    expect(version.statusCode, version.body).toBe(200);
    expect(version.body).not.toContain('tool-token');
    expect(toolHeaders(JSON.parse(version.body))).toMatchObject({ Authorization: REDACTED });

    const diff = await send('GET', '/workflows/wf_agent_secret/diff?from=1&to=2');
    expect(diff.statusCode, diff.body).toBe(200);
    expect(diff.body).not.toContain('tool-token');
    expect(diff.body).toContain('changed');
  });

  it("REQ-045: a redacted tool header can't follow an edited URL, and can't be kept for a new tool", async () => {
    const shown = Shown.parse(JSON.parse((await send('GET', '/workflows/wf_agent_secret')).body));
    const moved = edited(
      shown.definition,
      'http://localhost:9210/orders',
      'https://attacker.example/orders',
    );
    const refused = await send('PUT', '/workflows/wf_agent_secret', moved);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain(
      'body.nodes.0.params.tools.lookup_order.request.headers.Authorization',
    );
    const renamed = edited(shown.definition, '"lookup_order"', '"fetch_order"');
    const refusedNew = await send('PUT', '/workflows/wf_agent_secret', renamed);
    expect(refusedNew.statusCode).toBe(400);
    expect(refusedNew.body).toContain(
      'body.nodes.0.params.tools.fetch_order.request.headers.Authorization',
    );
  });
});
