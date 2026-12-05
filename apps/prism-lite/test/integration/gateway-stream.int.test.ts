import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { costMicros } from '../../src/domain/prices.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import { startMockProvider, type MockProvider } from '../support/mock-providers.js';
import { createPrismDb, usage, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let alpha: MockProvider;
let beta: MockProvider;
let app: PrismFastify;
let url: string;

beforeAll(async () => {
  [db, alpha, beta] = await Promise.all([
    createPrismDb(),
    startMockProvider('alpha'),
    startMockProvider('beta'),
  ]);
  const upstream = createUpstreamClient({
    baseUrls: { alpha: alpha.baseUrl, beta: beta.baseUrl },
    apiKey: 'mock-key',
    maxResponseBytes: 1_048_576,
  });
  const gateway = createGatewayService(
    {
      attemptTimeoutMs: 2_000,
      minAttemptMs: 100,
      defaultMaxTokens: 64,
      holdGraceMs: 30_000,
      streamIdleMs: 2_000,
      streamMaxMs: 20_000,
    },
    {
      keys: createKeyRepository(db.wide),
      meter: createMeterRepository(db.wide),
      upstream,
      streamer: upstream,
      requests: createRequestRepository(db.wide),
      log: { warn: () => undefined, info: () => undefined },
      newId: randomUUID,
      now: () => performance.now(),
    },
  );
  app = buildApp({ logger: pino({ level: 'silent' }), chat: createChatController(gateway) });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr: AddressInfo | string | null = app.server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  url = `http://127.0.0.1:${String(addr.port)}/v1/chat/completions`;
}, 60_000);

afterAll(async () => {
  // The client's pooled keep-alive sockets would hold close() open.
  app.server.closeAllConnections();
  await app.close();
  await Promise.all([alpha.stop(), beta.stop()]);
  await db.drop();
});

beforeEach(async () => {
  await Promise.all([alpha.setMode({}), beta.setMode({})]);
});

const SHOWCASE = { origin: 'showcase', maxRetries: 0, semanticCache: false, stream: true } as const;

async function streamKey() {
  const key = `pk_${randomUUID()}`;
  return { key, vk: await db.seedKey(key, { policy: SHOWCASE }) };
}

function post(key: string, signal?: AbortSignal) {
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'fast',
      messages: [{ role: 'user', content: 'what is a circuit breaker' }],
      max_tokens: 64,
      stream: true,
    }),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Each SSE block with the time it arrived. */
async function readEvents(res: Response): Promise<{ at: number; text: string }[]> {
  const out: { at: number; text: string }[] = [];
  const reader = res.body?.getReader();
  if (reader === undefined) throw new Error('no body');
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i = buf.indexOf('\n\n');
    while (i >= 0) {
      out.push({ at: performance.now(), text: buf.slice(0, i) });
      buf = buf.slice(i + 2);
      i = buf.indexOf('\n\n');
    }
  }
  return out;
}

async function rowsFor(keyId: string) {
  const res = await db.pool.query<{
    status: number;
    error_code: string | null;
    provider: string;
    fallback: boolean;
    cost: string;
    prompt_tokens: number | null;
    completion_tokens: number | null;
  }>(
    `SELECT status, error_code, provider, fallback, cost_micros::text AS cost, prompt_tokens,
            completion_tokens
     FROM prism.requests WHERE key_id = $1`,
    [keyId],
  );
  return res.rows;
}

async function reservations(keyId: string) {
  const res = await db.pool.query<{ status: string }>(
    'SELECT status FROM prism.reservations WHERE key_id = $1',
    [keyId],
  );
  return res.rows.map((r) => r.status);
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('Prism streaming over HTTP (REQ-523)', () => {
  it('REQ-523: the first token reaches the client while the provider is still sending', async () => {
    const { key, vk } = await streamKey();
    const res = await post(key);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(res.headers.get('x-prism-provider')).toBe('alpha');
    expect(res.headers.get('x-prism-fallback')).toBe('false');
    expect(res.headers.get('x-prism-cache')).toBe('miss');
    expect(res.headers.get('x-prism-cost-usd')).toMatch(/^\d+\.\d{6}$/);
    const events = await readEvents(res);
    const content = events.filter((e) => /"content": ?"[^"]/.test(e.text));
    // The mock paces each word by 20 ms; buffering would deliver them all at once at the end.
    expect(content.length).toBeGreaterThan(5);
    const last = events.at(-1);
    const first = content[0];
    if (last === undefined || first === undefined) throw new Error('no events');
    expect(last.at - first.at).toBeGreaterThan(60);
    expect(last.text).toBe('data: [DONE]');
    const usageEvent = events.at(-2)?.text ?? '';
    expect(usageEvent.startsWith('event: prism.usage\ndata: ')).toBe(true);
    const reported: unknown = JSON.parse(usageEvent.split('data: ')[1] ?? '{}');
    expect(reported).toMatchObject({ estimated: false });
    const rows = await until(
      () => rowsFor(vk.id),
      (r) => r.length > 0,
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) throw new Error('no row');
    const cost = costMicros('alpha-small', row.prompt_tokens ?? -1, row.completion_tokens ?? -1);
    expect([row.status, row.error_code, BigInt(row.cost)]).toEqual([200, null, cost]);
    expect(reported).toMatchObject({ completion_tokens: row.completion_tokens });
    expect(await reservations(vk.id)).toEqual(['settled']);
    expect(await usage(db.pool, vk.id)).toEqual({ spent: cost, reserved: 0n });
  });

  it('REQ-523: fails over to the next provider before the first byte', async () => {
    await alpha.setMode({ mode: 'down' });
    const { key, vk } = await streamKey();
    const res = await post(key);
    expect([res.headers.get('x-prism-provider'), res.headers.get('x-prism-fallback')]).toEqual([
      'beta',
      'true',
    ]);
    expect((await readEvents(res)).at(-1)?.text).toBe('data: [DONE]');
    const rows = await until(
      () => rowsFor(vk.id),
      (r) => r.length > 0,
    );
    expect(rows[0]).toMatchObject({ provider: 'beta', fallback: true, status: 200 });
  });

  it('REQ-523: a client that disconnects mid-stream is settled exactly once', async () => {
    const { key, vk } = await streamKey();
    const ctl = new AbortController();
    const res = await post(key, ctl.signal);
    const reader = res.body?.getReader();
    await reader?.read();
    ctl.abort();
    const rows = await until(
      () => rowsFor(vk.id),
      (r) => r.length > 0,
    );
    // A second row or a second charge would show up after a short wait.
    await new Promise((r) => setTimeout(r, 300));
    expect(await rowsFor(vk.id)).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 200, error_code: 'client_closed' });
    expect(await reservations(vk.id)).toEqual(['settled']);
    const spent = (await usage(db.pool, vk.id))?.spent ?? -1n;
    expect(spent).toBe(BigInt(rows[0]?.cost ?? '-1'));
    expect(spent > 0n).toBe(true);
  });
});
