import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSsrfGuardedAgent } from '@relay/clients';
import { UpstreamError } from '@relay/engine';
import { mcpCallerFor } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
};

function rpcOf(raw: string): { method: string; id: unknown; params: unknown } | null {
  const v: unknown = JSON.parse(raw);
  if (typeof v !== 'object' || v === null || !('method' in v) || typeof v.method !== 'string')
    return null;
  return {
    method: v.method,
    id: 'id' in v ? v.id : undefined,
    params: 'params' in v ? v.params : undefined,
  };
}

/** A minimal 2025-11-25 Streamable HTTP server: the handshake, one tool, and a long answer. */
describe('the worker MCP caller (REQ-470)', () => {
  let server: Server;
  let url: string;
  const seen: { method: string; auth: string | undefined; params: unknown }[] = [];
  let padding = '';

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        if (req.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }
        const rpc = rpcOf(raw);
        if (rpc === null) {
          res.writeHead(400).end();
          return;
        }
        seen.push({ method: rpc.method, auth: req.headers.authorization, params: rpc.params });
        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result =
          rpc.method === 'initialize'
            ? {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake', version: '1' },
              }
            : rpc.method === 'tools/list'
              ? { tools: [{ name: 'search_issues', inputSchema: { type: 'object' } }] }
              : { content: [{ type: 'text', text: `found${padding}` }] };
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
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
    padding = '';
  });

  const request = (idempotencyKey: string | null) => ({
    url,
    authorization: 'Bearer t0k',
    tool: 'search_issues',
    arguments: { query: 'crash' },
    idempotencyKey,
  });

  it('REQ-470: lists, then calls with the token and the step key in _meta', async () => {
    const call = mcpCallerFor(loadWorkerConfig(BASE), null);
    const result = await call(request('run_1:4'), new AbortController().signal);
    expect(result).toMatchObject({ isError: false, content: [{ type: 'text', text: 'found' }] });
    const methods = seen.map((s) => s.method);
    expect(methods.indexOf('tools/list')).toBeLessThan(methods.indexOf('tools/call'));
    expect(seen.find((s) => s.method === 'tools/call')?.params).toMatchObject({
      name: 'search_issues',
      arguments: { query: 'crash' },
      _meta: { 'relay/idempotency_key': 'run_1:4' },
    });
    expect(seen.every((s) => s.auth === 'Bearer t0k')).toBe(true);
    // A read-only call has no key, so no _meta goes out.
    seen.length = 0;
    await call(request(null), new AbortController().signal);
    expect(seen.find((s) => s.method === 'tools/call')?.params).not.toHaveProperty('_meta');
  });

  it("REQ-470: the call uses the worker's SSRF guard and its UPSTREAM_MAX_RESPONSE_BYTES cap", async () => {
    const guarded = mcpCallerFor(loadWorkerConfig(BASE), createSsrfGuardedAgent({ allow: [] }));
    await expect(guarded(request(null), new AbortController().signal)).rejects.toMatchObject({
      code: 'destination_blocked',
    });
    expect(seen).toEqual([]);
    padding = 'x'.repeat(4_096);
    const capped = mcpCallerFor(
      loadWorkerConfig({ ...BASE, UPSTREAM_MAX_RESPONSE_BYTES: '2048' }),
      null,
    );
    const err: unknown = await capped(request(null), new AbortController().signal).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ code: 'response_too_large', class: 'permanent' });
  });
});
