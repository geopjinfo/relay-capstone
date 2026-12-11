import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { StreamFailure } from '../../src/clients/upstream-stream.js';
import type { StreamEvent, UpstreamStreamCall } from '../../src/domain/ports.js';

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
let handler: Handler = (_q, _b, res) => res.end();
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr: AddressInfo | string | null = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${String(addr.port)}/v1`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const client = (maxResponseBytes = 4_000) =>
  createUpstreamClient({ baseUrls: { alpha: base }, apiKey: 'up-key', maxResponseBytes });

const call = (over: Partial<UpstreamStreamCall> = {}): UpstreamStreamCall => ({
  target: { provider: 'alpha', model: 'alpha-small' },
  body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 },
  timeoutMs: 500,
  idleMs: 500,
  maxMs: 5_000,
  signal: new AbortController().signal,
  ...over,
});

const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
const USAGE = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n`;
const sse = (res: ServerResponse) =>
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function drain(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const contentOf = (e: StreamEvent): unknown => {
  const choices = e.data['choices'];
  if (!Array.isArray(choices)) return undefined;
  const first: unknown = choices[0];
  if (typeof first !== 'object' || first === null || !('delta' in first)) return undefined;
  const delta = first.delta;
  return typeof delta === 'object' && delta !== null && 'content' in delta
    ? delta.content
    : undefined;
};

describe('upstream stream', () => {
  it('REQ-523: sends stream true with include_usage forced, whatever the caller sent', async () => {
    let sent: unknown;
    handler = (_q, body, res) => {
      sent = JSON.parse(body);
      sse(res);
      res.end(`${chunk('a')}data: [DONE]\n\n`);
    };
    const r = await client().stream(
      call({ body: { messages: [], stream_options: { include_usage: false } } }),
    );
    expect(r.kind).toBe('open');
    expect(sent).toMatchObject({
      model: 'alpha-small',
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('REQ-523: opens on the first event while the provider is still sending', async () => {
    let finish: () => void = () => undefined;
    handler = (_q, _b, res) => {
      sse(res);
      res.write(chunk('first '));
      finish = () => res.end(`${chunk('second')}${USAGE}data: [DONE]\n\n`);
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    expect(contentOf(r.first)).toBe('first ');
    finish();
    const rest = await drain(r.rest);
    expect(rest.map(contentOf)).toEqual(['second', undefined]);
    expect(rest[1]?.data['usage']).toEqual({ prompt_tokens: 3, completion_tokens: 2 });
  });

  it('REQ-523: keeps the raw data text, and reads CRLF, split data lines and comments', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.write(': keep-alive\r\n\r\n');
      res.write('data: {"choices":\r\ndata: [],"x":1}\r\n\r\n');
      res.end('data: [DONE]\r\n\r\n');
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    expect(r.first.data).toEqual({ choices: [], x: 1 });
    expect(r.first.raw).toBe('{"choices":\n[],"x":1}');
    expect(await drain(r.rest)).toEqual([]);
  });

  it('REQ-523: an LF line followed by a CRLF blank line ends an event', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.write('data: {"n":1}\n\r\ndata: {"n":2}\n\r\n');
      res.end('data: [DONE]\n\r\n');
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    expect(r.first.data).toEqual({ n: 1 });
    expect((await drain(r.rest)).map((e) => e.data)).toEqual([{ n: 2 }]);
  });

  it('REQ-523: an event split across reads is joined before it is parsed', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      const text = chunk('joined');
      res.write(text.slice(0, 9));
      setTimeout(() => res.end(`${text.slice(9)}data: [DONE]\n\n`), 20);
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    expect(contentOf(r.first)).toBe('joined');
  });

  it('REQ-523: a refusal before the first event fails like a plain call, so failover can run', async () => {
    const cases: [number, string][] = [
      [429, 'rate_limited'],
      [408, 'timeout'],
      [503, 'unavailable'],
      [400, 'rejected'],
    ];
    for (const [status, failure] of cases) {
      handler = (_q, _b, res) => {
        res.writeHead(status, { 'content-type': 'application/json' }).end('{}');
      };
      expect(await client().stream(call())).toMatchObject({ kind: 'failed', failure, status });
    }
  });

  it('REQ-523: a 200 that is not an event stream fails before the first byte', async () => {
    handler = (_q, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[]}');
    };
    expect(await client().stream(call())).toMatchObject({ kind: 'failed', failure: 'unavailable' });
  });

  it('REQ-523: a stream that ends or says [DONE] before any event fails before the first byte', async () => {
    for (const body of ['', 'data: [DONE]\n\n']) {
      handler = (_q, _b, res) => {
        sse(res);
        res.end(body);
      };
      expect(await client().stream(call())).toMatchObject({
        kind: 'failed',
        failure: 'unavailable',
      });
    }
  });

  it('REQ-523: no first event within the attempt timeout is a timeout', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.write(': waiting\n\n');
    };
    const started = Date.now();
    const r = await client().stream(call({ timeoutMs: 150 }));
    expect(r).toMatchObject({ kind: 'failed', failure: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('REQ-523: a gap longer than the idle limit after the first event ends the stream', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.write(chunk('a'));
    };
    const r = await client().stream(call({ idleMs: 100 }));
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    await expect(drain(r.rest)).rejects.toMatchObject({
      name: 'StreamFailure',
      failure: 'timeout',
    });
  });

  it('REQ-523: time spent by a slow consumer does not count as provider silence', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.end(`${chunk('a')}${chunk('b')}${chunk('c')}data: [DONE]\n\n`);
    };
    const r = await client().stream(call({ idleMs: 100 }));
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    const seen: unknown[] = [];
    for await (const e of r.rest) {
      seen.push(contentOf(e));
      await wait(250);
    }
    expect(seen).toEqual(['b', 'c']);
  });

  it('REQ-523: a provider error event fails the stream, before or after the first event', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.end('event: error\ndata: {"error":{"message":"overloaded"}}\n\n');
    };
    expect(await client().stream(call())).toMatchObject({ kind: 'failed', failure: 'unavailable' });

    handler = (_q, _b, res) => {
      sse(res);
      res.end(`${chunk('a')}event: error\ndata: {"error":{}}\n\n`);
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    await expect(drain(r.rest)).rejects.toMatchObject({ failure: 'unavailable' });
  });

  it('REQ-523: a stream that keeps sending past the total limit is ended', async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_q, _b, res) => {
      sse(res);
      res.write(chunk('a'));
      timer = setInterval(() => res.write(chunk('b')), 20);
      res.on('close', () => {
        clearInterval(timer);
      });
    };
    const r = await client(1_000_000).stream(call({ idleMs: 500, maxMs: 200 }));
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    await expect(drain(r.rest)).rejects.toMatchObject({ failure: 'timeout' });
  });

  it('REQ-523: data that is not a JSON object fails, before or after the first event', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.end('data: [1,2]\n\n');
    };
    expect(await client().stream(call())).toMatchObject({ kind: 'failed', failure: 'unavailable' });

    handler = (_q, _b, res) => {
      sse(res);
      res.end(`${chunk('a')}data: not json\n\n`);
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    await expect(drain(r.rest)).rejects.toBeInstanceOf(StreamFailure);
  });

  it('REQ-523: a stream past the byte cap is cut off', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.write(chunk('a'));
      setTimeout(() => res.end(`${chunk('x'.repeat(600))}data: [DONE]\n\n`), 30);
    };
    const r = await client(400).stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    await expect(drain(r.rest)).rejects.toMatchObject({ failure: 'unavailable' });
  });

  it('REQ-523: a connection that ends without [DONE] is a broken stream', async () => {
    handler = (_q, _b, res) => {
      sse(res);
      res.end(chunk('a') + chunk('b'));
    };
    const r = await client().stream(call());
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    await expect(drain(r.rest)).rejects.toMatchObject({ failure: 'unavailable' });
  });

  it('REQ-523: the caller aborting, breaking out or cancelling closes the upstream request', async () => {
    let closed = 0;
    handler = (_q, _b, res) => {
      sse(res);
      res.write(chunk('a') + chunk('b'));
      res.on('close', () => (closed += 1));
    };
    const ctl = new AbortController();
    const r = await client().stream(call({ idleMs: 5_000, signal: ctl.signal }));
    if (r.kind !== 'open') throw new Error(`not open: ${r.message}`);
    const iter = r.rest[Symbol.asyncIterator]();
    await iter.next();
    const pending = iter.next();
    ctl.abort();
    await expect(pending).rejects.toBeDefined();

    const r2 = await client().stream(call({ idleMs: 5_000 }));
    if (r2.kind !== 'open') throw new Error(`not open: ${r2.message}`);
    for await (const e of r2.rest) {
      expect(contentOf(e)).toBe('b');
      break;
    }

    const r3 = await client().stream(call({ idleMs: 5_000 }));
    if (r3.kind !== 'open') throw new Error(`not open: ${r3.message}`);
    r3.cancel();
    await wait(100);
    expect(closed).toBe(3);
  });
});
