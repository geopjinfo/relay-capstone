import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSsrfGuardedAgent } from '@relay/clients';
import { Connection, ErrorBody } from '@relay/contract';
import type { ConnectionProbe, McpToolsProbe } from '../../../src/services/connection-service.js';
import { createMcpToolsProbe } from '../../../src/wiring.js';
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
  const probed: { url: string; authorization: string | undefined }[] = [];
  let listed: string[] = [];
  const mcpToolsProbe: McpToolsProbe = (server) => {
    probed.push({ url: server.url, authorization: server.authorization });
    return Promise.resolve({ kind: 'tools', names: listed });
  };
  beforeAll(async () => {
    h = await startApi({
      env: { ...ENV, RELAY_MCP_CLIENT: 'true' },
      connectionProbe: probe,
      mcpToolsProbe,
    });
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

  it('REQ-470: a check lists the server’s tools with the sealed token and records which allowlisted tools it lacks; any other url is refused', async () => {
    await put(h, 'CHECKED_MCP', mcp());
    probed.length = 0;
    sent.length = 0;
    const check = (url: string) =>
      h.app.inject({
        method: 'POST',
        url: '/connections/CHECKED_MCP/check',
        headers: JSON_AUTH,
        payload: JSON.stringify({ url }),
      });
    listed = ['search_issues', 'create_issue', 'delete_repo'];
    const good = await check('https://mcp.example.com/mcp');
    expect(good.statusCode, good.body).toBe(200);
    expect(JSON.parse(good.body)).toMatchObject({ status: 'ok', error: null });
    expect(probed).toEqual([{ url: 'https://mcp.example.com/mcp', authorization: TOKEN }]);
    expect(good.body).not.toContain('mcp_live');

    listed = ['search_issues'];
    const short = await check('https://mcp.example.com/mcp');
    expect(JSON.parse(short.body)).toMatchObject({
      status: 'failing',
      error: 'tools not listed: create_issue',
    });

    const other = await check('https://mcp.example.com/other');
    expect(other.statusCode).toBe(422);
    expect(errorOf(other.body).code).toBe('connection_check_refused');
    expect(probed).toHaveLength(2);
    // The GET probe is never used for an mcp connection.
    expect(sent).toEqual([]);
  });
});

describe('mcp connection checks against a real server (REQ-470)', () => {
  let server: Server;
  let base: string;
  const auth: (string | undefined)[] = [];
  let status = 200;
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        // The client ends its session with a DELETE, which has no body.
        if (req.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }
        auth.push(req.headers.authorization);
        if (status !== 200) {
          res.writeHead(status).end();
          return;
        }
        const rpc: unknown = JSON.parse(raw);
        const method = typeof rpc === 'object' && rpc !== null && 'method' in rpc ? rpc.method : '';
        const id = typeof rpc === 'object' && rpc !== null && 'id' in rpc ? rpc.id : undefined;
        if (id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result =
          method === 'initialize'
            ? {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake', version: '1' },
              }
            : method === 'tools/list'
              ? { tools: [{ name: 'search_issues', inputSchema: { type: 'object' } }] }
              : undefined;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            result === undefined
              ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
              : { jsonrpc: '2.0', id, result },
          ),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
  });

  it('REQ-470: the wired probe speaks MCP to the server, sends the token, and records an HTTP refusal by its status', async () => {
    const h = await startApi({
      env: { ...ENV, RELAY_MCP_CLIENT: 'true' },
      mcpToolsProbe: createMcpToolsProbe(
        createSsrfGuardedAgent({ allow: [], blocked: () => false }),
      ),
    });
    try {
      const body = mcp({
        config: { url: `${base}/mcp`, tools: 'search_issues' },
        allowed_origins: [base],
      });
      expect((await put(h, 'LOCAL', body)).statusCode).toBe(201);
      const check = () =>
        h.app.inject({
          method: 'POST',
          url: '/connections/LOCAL/check',
          headers: JSON_AUTH,
          payload: JSON.stringify({ url: `${base}/mcp` }),
        });
      const res = await check();
      expect(JSON.parse(res.body)).toMatchObject({ status: 'ok' });
      expect(auth.length).toBeGreaterThan(0);
      expect(auth.every((a) => a === TOKEN)).toBe(true);
      status = 401;
      expect(JSON.parse((await check()).body)).toMatchObject({
        status: 'failing',
        http_status: 401,
        error: 'HTTP 401',
      });
    } finally {
      status = 200;
      await h.close();
    }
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
