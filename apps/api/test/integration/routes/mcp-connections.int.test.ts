import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Connection, ErrorBody } from '@relay/contract';
import type { ConnectionProbe } from '../../../src/services/connection-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 9);
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_SECRETS: 'true',
  RELAY_CONNECTIONS: 'true',
  RELAY_SECRETS_KEK: KEK.toString('base64'),
};
const TOKEN = 'Bearer mcp_live_never-print-this-one';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

const mcp = (over: Record<string, unknown> = {}) => ({
  type: 'mcp',
  config: {
    url: 'https://mcp.example.com/mcp',
    tools: 'search_issues,create_issue',
    read_only_tools: 'search_issues',
  },
  secrets: { token: TOKEN },
  allowed_origins: ['https://mcp.example.com'],
  ...over,
});

function put(h: ApiHarness, name: string, body: unknown) {
  return h.app.inject({
    method: 'PUT',
    url: `/connections/${name}`,
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
}

describe('mcp connections (REQ-470)', () => {
  let h: ApiHarness;
  const sent: string[] = [];
  const probe: ConnectionProbe = (req) => {
    sent.push(req.url);
    return Promise.resolve({ kind: 'response', status: 200 });
  };
  beforeAll(async () => {
    h = await startApi({ env: { ...ENV, RELAY_MCP_CLIENT: 'true' }, connectionProbe: probe });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-470: a put stores the url and tool lists as config, seals the token, and no answer carries it', async () => {
    const res = await put(h, 'GITHUB_MCP', mcp());
    expect(res.statusCode, res.body).toBe(201);
    const made = Connection.parse(JSON.parse(res.body));
    expect(made).toMatchObject({
      type: 'mcp',
      allowed_origins: ['https://mcp.example.com:443'],
      versions: [
        expect.objectContaining({
          version: 1,
          config: {
            url: 'https://mcp.example.com/mcp',
            tools: 'search_issues,create_issue',
            read_only_tools: 'search_issues',
          },
        }),
      ],
    });
    const read = await h.app.inject({
      method: 'GET',
      url: '/connections/GITHUB_MCP',
      headers: AUTH,
    });
    for (const r of [res, read]) expect(r.body).not.toContain('mcp_live');
    const row = await h.tdb.pool.query<{ type: string }>(
      "SELECT type FROM connection_versions WHERE name = 'GITHUB_MCP'",
    );
    expect(row.rows).toEqual([{ type: 'mcp' }]);
    // A server with no token is fine: some local MCP servers take none.
    const open = await put(h, 'LOCAL_MCP', mcp({ secrets: {} }));
    expect(open.statusCode, open.body).toBe(201);
  });

  it("REQ-470: a put whose allowed origins miss the server's own origin is refused and stores nothing", async () => {
    const res = await put(h, 'ELSEWHERE', mcp({ allowed_origins: ['https://api.example.com'] }));
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body)).toMatchObject({ code: 'invalid_request' });
    expect(errorOf(res.body).message).toContain('https://mcp.example.com:443');
    const portOff = await put(
      h,
      'ELSEWHERE',
      mcp({ allowed_origins: ['https://mcp.example.com:8443'] }),
    );
    expect(portOff.statusCode).toBe(400);
    const get = await h.app.inject({ method: 'GET', url: '/connections/ELSEWHERE', headers: AUTH });
    expect(get.statusCode).toBe(404);
  });

  it('REQ-470: a check of an mcp connection is refused and sends nothing, since its token is only for the MCP client', async () => {
    await put(h, 'CHECKED_MCP', mcp());
    sent.length = 0;
    const res = await h.app.inject({
      method: 'POST',
      url: '/connections/CHECKED_MCP/check',
      headers: JSON_AUTH,
      payload: JSON.stringify({ url: 'https://mcp.example.com/mcp' }),
    });
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body).code).toBe('connection_check_refused');
    expect(sent).toEqual([]);
  });
});

describe('mcp connections with RELAY_MCP_CLIENT off (REQ-470)', () => {
  it('REQ-470: a put of type mcp is refused, naming the flag, and other types still store', async () => {
    const h = await startApi({ env: ENV });
    try {
      const res = await put(h, 'GITHUB_MCP', mcp());
      expect(res.statusCode).toBe(400);
      expect(errorOf(res.body).message).toContain('RELAY_MCP_CLIENT');
      const bearer = await put(h, 'CRM', {
        type: 'bearer',
        config: {},
        secrets: { token: 'x' },
        allowed_origins: ['https://api.example.com'],
      });
      expect(bearer.statusCode).toBe(201);
    } finally {
      await h.close();
    }
  });
});
