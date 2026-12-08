import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UpstreamError } from '@relay/engine';
import { createSsrfGuardedAgent } from '../../../src/http/ssrf-guard.js';
import { callListedMcpTool, callMcpTool, listMcpTools } from '../../../src/mcp/mcp-client.js';

interface Rpc {
  readonly jsonrpc: '2.0';
  readonly id?: number | string;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'search_issues',
    description: 'Search issues',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_issue',
    description: 'Create an issue',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
  },
];

function parseRpc(raw: string): Rpc | null {
  const v: unknown = JSON.parse(raw);
  if (typeof v !== 'object' || v === null || !('method' in v) || typeof v.method !== 'string')
    return null;
  const id = 'id' in v && (typeof v.id === 'number' || typeof v.id === 'string') ? v.id : undefined;
  const params =
    'params' in v && typeof v.params === 'object' && v.params !== null
      ? Object.fromEntries(Object.entries(v.params))
      : undefined;
  return {
    jsonrpc: '2.0',
    method: v.method,
    ...(id === undefined ? {} : { id }),
    ...(params === undefined ? {} : { params }),
  };
}

type Answer = (rpc: Rpc, res: ServerResponse) => boolean;

/** A server speaking the 2025-11-25 Streamable HTTP transport, with hooks to misbehave. */
describe('MCP client (REQ-470)', () => {
  let server: Server;
  let url: string;
  const seen: { method: string; auth: string | undefined; params: unknown }[] = [];
  let answer: Answer = () => false;
  let sse = false;

  const reply = (res: ServerResponse, id: Rpc['id'], body: Record<string, unknown>) => {
    const message = JSON.stringify({ jsonrpc: '2.0', id, ...body });
    if (sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: ${message}\n\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
      res.end(message);
    }
  };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        // A 2025-11-25 server may refuse the optional GET stream; the client ends its session with a DELETE.
        if (req.method !== 'POST') {
          seen.push({
            method: req.method ?? '',
            auth: req.headers.authorization,
            params: undefined,
          });
          res.writeHead(405).end();
          return;
        }
        const rpc = parseRpc(raw);
        if (rpc === null) {
          res.writeHead(400).end();
          return;
        }
        seen.push({ method: rpc.method, auth: req.headers.authorization, params: rpc.params });
        if (answer(rpc, res)) return;
        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (rpc.method === 'initialize') {
          reply(res, rpc.id, {
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'fake', version: '1' },
            },
          });
          return;
        }
        if (rpc.method === 'tools/list') {
          reply(res, rpc.id, { result: { tools: TOOLS } });
          return;
        }
        if (rpc.method === 'tools/call') {
          const name = rpc.params?.['name'];
          if (name === 'create_issue') {
            reply(res, rpc.id, {
              result: {
                content: [{ type: 'text', text: 'created #7' }],
                structuredContent: { number: 7 },
              },
            });
            return;
          }
          reply(res, rpc.id, {
            result: { content: [{ type: 'text', text: 'no such repo' }], isError: true },
          });
          return;
        }
        reply(res, rpc.id, { error: { code: -32601, message: 'Method not found' } });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('no port');
    url = `http://127.0.0.1:${String(addr.port)}/mcp`;
  });
  afterAll(async () => {
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
  });
  beforeEach(() => {
    seen.length = 0;
    answer = () => false;
    sse = false;
  });

  const opts = (over: Partial<{ timeoutMs: number; maxResponseBytes: number }> = {}) => ({
    timeoutMs: 3_000,
    maxResponseBytes: 64 * 1024,
    signal: new AbortController().signal,
    ...over,
  });
  const upstream = async (p: Promise<unknown>): Promise<UpstreamError> => {
    try {
      await p;
    } catch (err) {
      if (err instanceof UpstreamError) return err;
      throw err;
    }
    throw new Error('expected an UpstreamError');
  };

  it('REQ-470: lists a server’s tools after the handshake, sending the connection’s Authorization on every request', async () => {
    const tools = await listMcpTools({ url, authorization: 'Bearer mcp-token' }, opts());
    expect(tools.map((t) => t.name)).toEqual(['search_issues', 'create_issue']);
    expect(tools[0]).toMatchObject({ description: 'Search issues' });
    expect(seen.map((s) => s.method)).toContain('initialize');
    expect(seen.map((s) => s.method)).toContain('tools/list');
    expect(seen.every((s) => s.auth === 'Bearer mcp-token')).toBe(true);
  });

  it('REQ-470: calls a tool with its arguments and the step key in _meta, and hands back an isError result without throwing', async () => {
    const made = await callMcpTool({ url }, 'create_issue', { title: 'x' }, opts(), {
      'relay/idempotency_key': 'run_1:4',
    });
    expect(made).toEqual({
      isError: false,
      content: [{ type: 'text', text: 'created #7' }],
      structuredContent: { number: 7 },
    });
    const call = seen.find((s) => s.method === 'tools/call');
    expect(call?.params).toMatchObject({
      name: 'create_issue',
      arguments: { title: 'x' },
      _meta: { 'relay/idempotency_key': 'run_1:4' },
    });
    expect(call?.auth).toBeUndefined();
    const failed = await callMcpTool({ url }, 'search_issues', { q: 'x' }, opts());
    expect(failed).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'no such repo' }],
    });
  });

  it('REQ-470: a listed call lists first and calls only a tool the server still lists', async () => {
    const made = await callListedMcpTool({ url }, 'create_issue', { title: 'x' }, opts());
    expect(made.isError).toBe(false);
    const methods = seen.map((s) => s.method);
    expect(methods.indexOf('tools/list')).toBeLessThan(methods.indexOf('tools/call'));
    seen.length = 0;
    const gone = await upstream(callListedMcpTool({ url }, 'delete_repo', {}, opts()));
    expect(gone).toMatchObject({
      code: 'upstream_invalid_response',
      class: 'permanent',
      message: 'MCP server no longer lists the tool delete_repo',
    });
    expect(seen.map((s) => s.method)).not.toContain('tools/call');
  });

  it('REQ-470: reads answers sent as an event stream', async () => {
    sse = true;
    const tools = await listMcpTools({ url }, opts());
    expect(tools).toHaveLength(2);
  });

  it('REQ-470: an answer past the byte cap fails as response_too_large, permanent', async () => {
    answer = (rpc, res) => {
      if (rpc.method !== 'tools/list') return false;
      const big = Array.from({ length: 500 }, (_, i) => ({
        name: `tool_${String(i)}`,
        description: 'y'.repeat(200),
        inputSchema: { type: 'object' },
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: big } }));
      return true;
    };
    const err = await upstream(listMcpTools({ url }, opts({ maxResponseBytes: 16 * 1024 })));
    expect(err).toMatchObject({ code: 'response_too_large', class: 'permanent' });
  });

  it('REQ-470: HTTP 401 is permanent and 503 transient, naming only the status', async () => {
    for (const [status, cls] of [
      [401, 'permanent'],
      [503, 'transient'],
    ] as const) {
      answer = (_rpc, res) => {
        res.writeHead(status, { 'content-type': 'text/plain' }).end('secret detail');
        return true;
      };
      const err = await upstream(listMcpTools({ url, authorization: 'Bearer t' }, opts()));
      expect(err).toMatchObject({ code: 'upstream_http', class: cls, status });
      expect(err.message).toBe(`MCP server answered HTTP ${String(status)}`);
    }
  });

  it('REQ-470: a redirect is never followed: permanent, naming the status, and its target never hears from us', async () => {
    let targetHits = 0;
    const target = createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200).end('{}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const addr = target.address();
    if (addr === null || typeof addr === 'string') throw new Error('no port');
    try {
      answer = (_rpc, res) => {
        res.writeHead(307, { location: `http://127.0.0.1:${String(addr.port)}/mcp` }).end();
        return true;
      };
      const err = await upstream(listMcpTools({ url, authorization: 'Bearer t' }, opts()));
      expect(err).toMatchObject({ code: 'upstream_http', class: 'permanent', status: 307 });
      expect(targetHits).toBe(0);
    } finally {
      await new Promise<void>((r) =>
        target.close(() => {
          r();
        }),
      );
    }
  });

  it('REQ-470: a server that never answers times out as transient, even after refusing the GET stream with 405', async () => {
    answer = (rpc) => rpc.method === 'tools/list';
    const err = await upstream(listMcpTools({ url }, opts({ timeoutMs: 500 })));
    expect(seen.map((s) => s.method)).toContain('GET');
    expect(err).toMatchObject({ code: 'upstream_timeout', class: 'transient' });
  });

  it('REQ-470: a version probe the server refused with 400 does not decide a later timeout or 503', async () => {
    answer = (rpc, res) => {
      if (rpc.method === 'server/discover') {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('unknown method');
        return true;
      }
      return rpc.method === 'initialize';
    };
    const slow = await upstream(listMcpTools({ url }, opts({ timeoutMs: 500 })));
    expect(seen.map((s) => s.method)).toEqual(
      expect.arrayContaining(['server/discover', 'initialize']),
    );
    expect(slow).toMatchObject({ code: 'upstream_timeout', class: 'transient' });
    answer = (rpc, res) => {
      if (rpc.method === 'server/discover') {
        res.writeHead(400).end();
        return true;
      }
      if (rpc.method !== 'initialize') return false;
      res.writeHead(503).end();
      return true;
    };
    expect(await upstream(listMcpTools({ url }, opts()))).toMatchObject({
      code: 'upstream_http',
      class: 'transient',
      status: 503,
    });
  });

  it('REQ-470: a connection dropped part way through an answer is transient', async () => {
    answer = (rpc, res) => {
      if (rpc.method !== 'tools/list') return false;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
      res.write('{"jsonrpc":"2.0","id":');
      setTimeout(() => res.socket?.destroy(), 20);
      return true;
    };
    expect(await upstream(listMcpTools({ url }, opts()))).toMatchObject({
      code: 'upstream_network',
      class: 'transient',
    });
  });

  it('REQ-470: HTTP 429 and a dropped connection are transient', async () => {
    answer = (rpc, res) => {
      if (rpc.method !== 'tools/list') return false;
      res.writeHead(429).end();
      return true;
    };
    expect(await upstream(listMcpTools({ url }, opts()))).toMatchObject({
      code: 'upstream_http',
      class: 'transient',
      status: 429,
    });
    answer = (rpc, res) => {
      if (rpc.method !== 'tools/list') return false;
      res.socket?.destroy();
      return true;
    };
    expect(await upstream(listMcpTools({ url }, opts()))).toMatchObject({
      code: 'upstream_network',
      class: 'transient',
    });
  });

  it('REQ-470: the SSRF-guarded dispatcher refuses a private address before connecting, permanently', async () => {
    const err = await upstream(
      listMcpTools({ url }, { ...opts(), dispatcher: createSsrfGuardedAgent({ allow: [] }) }),
    );
    expect(err).toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    expect(seen).toEqual([]);
  });

  it('REQ-470: an event stream past the byte cap fails as response_too_large', async () => {
    answer = (rpc, res) => {
      if (rpc.method !== 'tools/list') return false;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const tools = Array.from({ length: 300 }, (_, i) => ({
        name: `t${String(i)}`,
        inputSchema: { type: 'object', description: 'q'.repeat(200) },
      }));
      res.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools } })}\n\n`,
      );
      return true;
    };
    const err = await upstream(listMcpTools({ url }, opts({ maxResponseBytes: 8 * 1024 })));
    expect(err).toMatchObject({ code: 'response_too_large', class: 'permanent' });
  });

  it('REQ-470: a 200 that is not MCP (an HTML page) is permanent', async () => {
    answer = (_rpc, res) => {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html>login</html>');
      return true;
    };
    const err = await upstream(listMcpTools({ url }, opts()));
    expect(err).toMatchObject({ code: 'upstream_invalid_response', class: 'permanent' });
    expect(err.message).not.toContain('<html>');
  });

  it('REQ-470: each operation ends its 2025-11-25 session with a DELETE', async () => {
    await listMcpTools({ url }, opts());
    expect(seen.map((s) => s.method).at(-1)).toBe('DELETE');
  });

  it('REQ-470: a JSON-RPC error on a call is permanent and its text is printable and cut', async () => {
    answer = (rpc, res) => {
      if (rpc.method !== 'tools/call') return false;
      reply(res, rpc.id, { error: { code: -32602, message: `bad\u0007 ${'z'.repeat(500)}` } });
      return true;
    };
    const err = await upstream(callMcpTool({ url }, 'create_issue', {}, opts()));
    expect(err).toMatchObject({ code: 'upstream_invalid_response', class: 'permanent' });
    expect(err.message).not.toContain('\u0007');
    expect(err.message.length).toBeLessThan(260);
  });
});
