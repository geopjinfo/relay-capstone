import { createServer, type Server } from 'node:http';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { callMcpTool, listMcpTools } from '../../../src/mcp/mcp-client.js';

/** The SDK's own server, serving the 2026-07-28 revision with its stateless 2025 fallback. */
describe('MCP client against the reference server (REQ-470)', () => {
  let server: Server;
  let url: string;
  const versions: string[] = [];

  beforeAll(async () => {
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'reference', version: '1.0.0' });
      mcp.registerTool(
        'add',
        {
          description: 'Adds two numbers',
          inputSchema: z.object({ a: z.number(), b: z.number() }),
        },
        ({ a, b }) => ({
          content: [{ type: 'text', text: String(a + b) }],
          structuredContent: { sum: a + b },
        }),
      );
      return mcp;
    });
    server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const c of req) if (Buffer.isBuffer(c)) chunks.push(c);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers))
          if (typeof v === 'string') headers.set(k, v);
        const version = req.headers['mcp-protocol-version'];
        if (typeof version === 'string') versions.push(version);
        const answer = await handler.fetch(
          new Request(`http://127.0.0.1${req.url ?? '/'}`, {
            method: req.method ?? 'GET',
            headers,
            ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
          }),
        );
        res.writeHead(answer.status, Object.fromEntries(answer.headers.entries()));
        res.end(Buffer.from(await answer.arrayBuffer()));
      })();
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

  const opts = {
    timeoutMs: 3_000,
    maxResponseBytes: 64 * 1024,
    signal: new AbortController().signal,
  };

  it('REQ-470: negotiates the 2026-07-28 revision with a current server, then lists and calls its tools', async () => {
    const tools = await listMcpTools({ url }, opts);
    expect(tools.map((t) => t.name)).toEqual(['add']);
    expect(tools[0]?.inputSchema).toMatchObject({ type: 'object' });
    const sum = await callMcpTool({ url }, 'add', { a: 2, b: 3 }, opts);
    expect(sum).toMatchObject({ isError: false, structuredContent: { sum: 5 } });
    expect(versions).toContain('2026-07-28');
  });
});
