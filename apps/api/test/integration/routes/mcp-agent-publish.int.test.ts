import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_AGENT_NODE: 'true',
  RELAY_SECRETS: 'true',
  RELAY_CONNECTIONS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 5).toString('base64'),
};

const send = (h: ApiHarness, method: 'POST' | 'PUT', url: string, payload?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: payload === undefined ? AUTH : JSON_AUTH,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

function def(id: string, connection: string, tool = 'search_issues'): Record<string, unknown> {
  return {
    id,
    name: `MCP agent ${id}`,
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Triage the report',
          output_schema: {
            type: 'object',
            properties: { done: { type: 'boolean' } },
            required: ['done'],
          },
          tools: {
            search: {
              description: 'Searches issues.',
              input_schema: {
                type: 'object',
                properties: { query: { type: 'string' } },
                required: ['query'],
                additionalProperties: false,
              },
              mcp: { connection, tool },
            },
          },
        },
        next: null,
      },
    ],
  };
}

describe('agent MCP tools at publish and trigger (REQ-470)', () => {
  let on: ApiHarness;
  let off: ApiHarness;
  beforeAll(async () => {
    [on, off] = await Promise.all([
      startApi({ env: { ...ENV, RELAY_MCP_CLIENT: 'true' } }),
      startApi({ env: ENV }),
    ]);
    const mcp = {
      type: 'mcp',
      config: {
        url: 'https://mcp.example.com/mcp',
        tools: 'search_issues,create_issue',
        read_only_tools: 'search_issues',
      },
      secrets: { token: 'Bearer t' },
      allowed_origins: ['https://mcp.example.com'],
    };
    for (const [name, body] of [
      ['TRACKER', mcp],
      ['GONE', mcp],
      [
        'BILLING',
        {
          type: 'bearer',
          config: {},
          secrets: { token: 't' },
          allowed_origins: ['https://billing.example.com'],
        },
      ],
    ] as const) {
      const res = await send(on, 'PUT', `/connections/${name}`, body);
      expect(res.statusCode, res.body).toBe(201);
    }
    const disabled = await send(on, 'POST', '/connections/GONE/disable');
    expect(disabled.statusCode, disabled.body).toBeLessThan(300);
  });
  afterAll(async () => {
    await Promise.all([on.close(), off.close()]);
  });

  it('REQ-470: publish refuses an MCP tool with RELAY_MCP_CLIENT off', async () => {
    expect((await send(off, 'POST', '/workflows', def('wf_mcp_off', 'TRACKER'))).statusCode).toBe(
      201,
    );
    const refused = await send(off, 'POST', '/workflows/wf_mcp_off/publish');
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorOf(refused.body)).toMatchObject({
      code: 'invalid_param_type',
      details: [{ path: 'nodes.0.params.tools.search.mcp' }],
    });
  });

  it('REQ-470: publish refuses a connection that is missing, disabled, not mcp or does not allow the tool', async () => {
    const cases: [string, string, string, string][] = [
      ['wf_mcp_missing', 'NOPE', 'search_issues', 'mcp.connection'],
      ['wf_mcp_disabled', 'GONE', 'search_issues', 'mcp.connection'],
      ['wf_mcp_bearer', 'BILLING', 'search_issues', 'mcp.connection'],
      ['wf_mcp_tool', 'TRACKER', 'delete_repo', 'mcp.tool'],
    ];
    for (const [id, connection, tool, at] of cases) {
      expect((await send(on, 'POST', '/workflows', def(id, connection, tool))).statusCode).toBe(
        201,
      );
      const refused = await send(on, 'POST', `/workflows/${id}/publish`);
      expect(refused.statusCode, `${id} ${refused.body}`).toBe(422);
      expect(errorOf(refused.body), id).toMatchObject({
        code: 'invalid_connection_ref',
        details: [{ path: `nodes.0.params.tools.search.${at}` }],
      });
    }
  });

  it('REQ-470: a published MCP agent pins its connection at trigger and needs mcp_tools', async () => {
    expect((await send(on, 'POST', '/workflows', def('wf_mcp_ok', 'TRACKER'))).statusCode).toBe(
      201,
    );
    const published = await send(on, 'POST', '/workflows/wf_mcp_ok/publish');
    expect(published.statusCode, published.body).toBe(200);
    const trig = await send(on, 'POST', '/workflows/wf_mcp_ok/trigger', { input: {} });
    expect(trig.statusCode, trig.body).toBe(202);
    const { run_id: runId } = TriggerResponse.parse(JSON.parse(trig.body));
    const row = await on.tdb.pool.query<{
      connection_pins: Record<string, number>;
      required_features: string[];
    }>('SELECT connection_pins, required_features FROM runs WHERE id = $1', [runId]);
    expect(row.rows[0]?.connection_pins).toEqual({ TRACKER: 1 });
    expect(row.rows[0]?.required_features).toContain('mcp_tools');
  });
});
