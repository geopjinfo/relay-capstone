import { Agent, createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { emailRelay, type EmailRelay } from '../../src/email-outage.js';

// REQ-585 part three: the demo's email provider, a relay a visitor can take down.
const servers: Server[] = [];
const relays: EmailRelay[] = [];
afterEach(() => {
  for (const r of relays.splice(0)) r.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function mockWorld(delayMs = 0): Promise<{ url: URL; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ delivered: true, notification_id: `n${String(seen.length)}` }));
      }, delayMs);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: new URL(`http://127.0.0.1:${String(port)}`), seen };
}

async function relayTo(
  target: URL,
  opts: { outageMs?: number; gapMs?: number; now?: () => number } = {},
): Promise<EmailRelay> {
  const relay = emailRelay({
    target,
    host: '127.0.0.1',
    port: 0,
    outageMs: opts.outageMs ?? 200,
    gapMs: opts.gapMs ?? 60_000,
    log: pino({ level: 'silent' }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  relays.push(relay);
  await relay.start();
  return relay;
}

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function post(
  port: number,
  path = '/email/send',
  body = '{"to":"a@example.com","message":"m"}',
  agent?: Agent,
) {
  return new Promise<Answer>((resolve, reject) => {
    const req = request(
      {
        ...(agent === undefined ? {} : { agent }),
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', 'idempotency-key': 'run_1:2' },
      },
      (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString()));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const errnoOf = (err: unknown): unknown =>
  typeof err === 'object' && err !== null ? Reflect.get(err, 'code') : undefined;

describe('REQ-585: the demo email relay', () => {
  it('REQ-585: passes an email send through with its key and body, and closes the connection', async () => {
    const world = await mockWorld();
    const relay = await relayTo(world.url);
    const answer = await post(relay.port);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ delivered: true, notification_id: 'n1' });
    expect(answer.headers.connection).toBe('close');
    expect(world.seen).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: '/email/send',
        body: '{"to":"a@example.com","message":"m"}',
      }),
    ]);
    expect(world.seen[0]?.headers['idempotency-key']).toBe('run_1:2');
  });

  it('REQ-585: passes nothing but POST /email/send', async () => {
    const world = await mockWorld();
    const relay = await relayTo(world.url);
    expect((await post(relay.port, '/admin/config')).status).toBe(404);
    expect((await post(relay.port, '/orders/ord_2001/refund')).status).toBe(404);
    expect(world.seen).toEqual([]);
  });

  it('REQ-585: an outage refuses connections, then the relay takes sends again', async () => {
    const world = await mockWorld();
    const relay = await relayTo(world.url, { outageMs: 300 });
    const port = relay.port;
    const started = relay.outage();
    expect(started.ok).toBe(true);
    expect(relay.downUntil()).not.toBeNull();
    const refused = await post(port).catch((e: unknown) => e);
    expect(errnoOf(refused)).toBe('ECONNREFUSED');
    expect(world.seen).toEqual([]);
    await new Promise((r) => setTimeout(r, 450));
    expect(relay.downUntil()).toBeNull();
    expect((await post(port)).status).toBe(200);
  });

  it('REQ-585: a client that keeps sockets alive still has its next send refused in an outage', async () => {
    const world = await mockWorld();
    const relay = await relayTo(world.url, { outageMs: 300 });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      expect((await post(relay.port, '/email/send', '{}', agent)).status).toBe(200);
      relay.outage();
      const refused = await post(relay.port, '/email/send', '{}', agent).catch((e: unknown) => e);
      expect(errnoOf(refused)).toBe('ECONNREFUSED');
      expect(world.seen).toHaveLength(1);
    } finally {
      agent.destroy();
    }
  });

  it('REQ-585: forwards the fixed route only, never the caller query or hop-by-hop headers', async () => {
    const world = await mockWorld();
    const relay = await relayTo(world.url);
    expect((await post(relay.port, '/email/send?x=1')).status).toBe(200);
    expect(world.seen[0]?.url).toBe('/email/send');
    expect(world.seen[0]?.headers['keep-alive']).toBeUndefined();
  });

  it('REQ-585: email stays down, and says so, until the port can be taken again', async () => {
    const world = await mockWorld();
    const relay = await relayTo(world.url, { outageMs: 100 });
    const port = relay.port;
    relay.outage();
    const squatter = createServer();
    servers.push(squatter);
    await new Promise<void>((r) => squatter.listen(port, '127.0.0.1', r));
    await new Promise((r) => setTimeout(r, 250));
    expect(relay.downUntil() ?? 0).toBeGreaterThan(Date.now());
    squatter.close();
    await new Promise((r) => setTimeout(r, 1_300));
    expect(relay.downUntil()).toBeNull();
    expect((await post(port)).status).toBe(200);
  });

  it('REQ-585: a send already in flight when email goes down still finishes', async () => {
    const world = await mockWorld(150);
    const relay = await relayTo(world.url, { outageMs: 300 });
    const inFlight = post(relay.port);
    await new Promise((r) => setTimeout(r, 50));
    relay.outage();
    expect((await inFlight).status).toBe(200);
  });

  it('REQ-585: one outage a minute, across every visitor', async () => {
    let t = 1_000_000;
    const world = await mockWorld();
    const relay = await relayTo(world.url, { outageMs: 45_000, now: () => t });
    expect(relay.outage()).toEqual({ ok: true, downUntil: 1_045_000 });
    t += 20_000;
    expect(relay.outage()).toEqual({ ok: false, retryAfterMs: 40_000 });
    t += 40_000;
    expect(relay.outage().ok).toBe(true);
  });

  it('REQ-585: a mock world that does not answer is a 502, not a hung send', async () => {
    const world = await mockWorld();
    const gone = new URL(world.url);
    gone.port = '1';
    const relay = await relayTo(gone);
    const answer = await post(relay.port);
    expect(answer.status).toBe(502);
  });
});
