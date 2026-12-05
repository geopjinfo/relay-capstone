import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import { startMockProvider, type MockProvider } from '../support/mock-providers.js';
import { awayFromMinuteEdge, createPrismDb, usage, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let alpha: MockProvider;
let beta: MockProvider;
let app: PrismFastify;
const warnings: string[] = [];
const attempts: Readonly<Record<string, unknown>>[] = [];

beforeAll(async () => {
  [db, alpha, beta] = await Promise.all([
    createPrismDb(),
    startMockProvider('alpha'),
    startMockProvider('beta'),
  ]);
  const gateway = createGatewayService(
    { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 64, holdGraceMs: 30_000 },
    {
      keys: createKeyRepository(db.wide),
      meter: createMeterRepository(db.wide),
      upstream: createUpstreamClient({
        baseUrls: { alpha: alpha.baseUrl, beta: beta.baseUrl },
        apiKey: 'mock-key',
        maxResponseBytes: 1_048_576,
      }),
      requests: createRequestRepository(db.wide),
      log: { warn: (_f, msg) => warnings.push(msg), info: (f) => attempts.push(f) },
      newId: randomUUID,
      now: () => performance.now(),
    },
  );
  app = buildApp({ logger: pino({ level: 'silent' }), chat: createChatController(gateway) });
}, 60_000);

afterAll(async () => {
  await app.close();
  await Promise.all([alpha.stop(), beta.stop()]);
  await db.drop();
});

beforeEach(async () => {
  await Promise.all([alpha.setMode({}), beta.setMode({})]);
  attempts.length = 0;
});

const BODY = {
  model: 'fast',
  messages: [{ role: 'user', content: 'what is a circuit breaker' }],
  max_tokens: 64,
};

function call(
  key: string | undefined,
  over: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { ...(key === undefined ? {} : { authorization: `Bearer ${key}` }), ...headers },
    payload: { ...BODY, ...over },
  });
}

async function newKey(over: Parameters<PrismDb['seedKey']>[1] = {}) {
  const key = `pk_${randomUUID()}`;
  return { key, vk: await db.seedKey(key, over) };
}

async function rowsFor(keyId: string) {
  const res = await db.pool.query<{
    provider: string | null;
    model: string | null;
    status: number;
    error_code: string | null;
    fallback: boolean;
    cost: string;
    idempotency_key: string | null;
    trace_id: string | null;
    otel_trace_id: string | null;
    completion_tokens: number | null;
  }>(
    `SELECT provider, model, status, error_code, fallback, cost_micros::text AS cost,
            idempotency_key, trace_id, otel_trace_id, completion_tokens
     FROM prism.requests WHERE key_id = $1 ORDER BY created_at, id`,
    [keyId],
  );
  return res.rows;
}

describe('gateway over HTTP with the pack mocks', () => {
  it('REQ-120, REQ-121, REQ-126: answers an OpenAI-shaped call from alpha, logs and charges it', async () => {
    const { key, vk } = await newKey();
    const res = await call(
      key,
      {},
      {
        'idempotency-key': 'run-9:1',
        'x-relay-trace-id': 'trace-xyz',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-prism-provider']).toBe('alpha');
    expect(res.headers['x-prism-fallback']).toBe('false');
    expect(res.headers['x-prism-cache']).toBe('miss');
    const body: unknown = res.json();
    expect(body).toMatchObject({
      model: 'alpha-small',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant' } }],
    });
    const rows = await rowsFor(vk.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'alpha',
      model: 'alpha-small',
      status: 200,
      fallback: false,
      idempotency_key: 'run-9:1',
      trace_id: 'trace-xyz',
      otel_trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
    const cost = BigInt(rows[0]?.cost ?? '-1');
    expect(cost).toBeGreaterThan(0n);
    expect(res.headers['x-prism-cost-usd']).toBe(`0.${cost.toString().padStart(6, '0')}`);
    expect(await usage(db.pool, vk.id)).toEqual({ spent: cost, reserved: 0n });
  });

  it('REQ-122: missing key 401, wrong alias 403, each in the error shape and logged', async () => {
    const { key, vk } = await newKey({ allowedModels: ['fast'] });
    const none = await call(undefined);
    expect([none.statusCode, none.json()]).toEqual([
      401,
      {
        error: {
          code: 'invalid_api_key',
          type: 'authentication_error',
          message: 'invalid API key',
        },
      },
    ]);
    const smart = await call(key, { model: 'smart' });
    expect(smart.statusCode).toBe(403);
    expect(smart.json()).toMatchObject({ error: { code: 'model_not_allowed' } });
    expect((await rowsFor(vk.id)).map((r) => r.error_code)).toEqual(['model_not_allowed']);
  });

  it('REQ-125: with alpha down, beta answers and x-prism-fallback is true', async () => {
    await alpha.setMode({ mode: 'down' });
    const { key, vk } = await newKey();
    const res = await call(key, { model: 'smart' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-prism-provider']).toBe('beta');
    expect(res.headers['x-prism-fallback']).toBe('true');
    expect(res.json()).toMatchObject({ model: 'beta-large' });
    expect((await rowsFor(vk.id))[0]).toMatchObject({ provider: 'beta', fallback: true });
  });

  it('REQ-125: with alpha rate limited, beta answers', async () => {
    await alpha.setMode({ mode: 'rate_limited' });
    const { key } = await newKey();
    const res = await call(key);
    expect([res.statusCode, res.headers['x-prism-provider']]).toEqual([200, 'beta']);
  });

  it('REQ-128: a slow alpha times out inside the attempt budget and beta answers', async () => {
    await alpha.setMode({ latency_ms: 3_000 });
    const { key } = await newKey();
    const started = performance.now();
    const res = await call(key, {}, { 'x-prism-timeout-ms': '2500' });
    expect([res.statusCode, res.headers['x-prism-provider']]).toEqual([200, 'beta']);
    // Alpha really waited out its 1000 ms attempt before beta was asked.
    const took = performance.now() - started;
    expect(took).toBeGreaterThan(900);
    // Bounded by the deadline, with room for a loaded machine.
    expect(took).toBeLessThan(4_000);
  });

  it('REQ-128: both down is one pass, a 502, and costs nothing', async () => {
    await Promise.all([alpha.setMode({ mode: 'down' }), beta.setMode({ mode: 'down' })]);
    const { key, vk } = await newKey();
    const res = await call(key);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'upstream_unavailable' } });
    expect(await usage(db.pool, vk.id)).toEqual({ spent: 0n, reserved: 0n });
    expect((await rowsFor(vk.id))[0]).toMatchObject({ status: 502, cost: '0', provider: 'beta' });
  });

  it('REQ-128: a repeated Idempotency-Key is never deduped', async () => {
    const { key, vk } = await newKey();
    const headers = { 'idempotency-key': 'run-1:4' };
    const [a, b] = [await call(key, {}, headers), await call(key, {}, headers)];
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const rows = await rowsFor(vk.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.idempotency_key === 'run-1:4')).toBe(true);
    const spent = rows.reduce((s, r) => s + BigInt(r.cost), 0n);
    expect(await usage(db.pool, vk.id)).toEqual({ spent, reserved: 0n });
  });

  it('REQ-123: a budget too small for the hold is a 402 before any upstream call', async () => {
    const { key, vk } = await newKey({ monthlyBudgetMicros: 1n });
    const res = await call(key);
    expect(res.statusCode).toBe(402);
    expect((await rowsFor(vk.id))[0]).toMatchObject({
      provider: null,
      error_code: 'budget_exhausted',
    });
  });

  it('REQ-124: past the RPM the call is a 429 with Retry-After', async () => {
    await awayFromMinuteEdge();
    const { key } = await newKey({ rpmLimit: 1 });
    expect((await call(key)).statusCode).toBe(200);
    const limited = await call(key);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.json()).toMatchObject({ error: { code: 'rate_limited' } });
  }, 30_000);

  it('REQ-121: a streaming request is refused, not half-served', async () => {
    const { key } = await newKey();
    const res = await call(key, { stream: true });
    expect(res.statusCode).toBe(400);
    expect(warnings).toEqual([]);
  });

  it('REQ-527: a showcase key asking for auto gets smart for a hard prompt, logged as auto', async () => {
    const { key, vk } = await newKey({
      allowedModels: ['auto', 'fast', 'smart'],
      policy: { origin: 'showcase', maxRetries: 0, semanticCache: false, stream: false },
    });
    const hard = 'Explain why two-phase commit blocks when the coordinator fails.';
    const res = await call(key, { model: 'auto', messages: [{ role: 'user', content: hard }] });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-prism-route-reason']).toMatch(/^smart score=0\.\d\d drivers=/);
    expect(res.json()).toMatchObject({ model: 'alpha-large' });
    const logged = await db.pool.query<{ alias: string; model: string }>(
      'SELECT alias, model FROM prism.requests WHERE key_id = $1',
      [vk.id],
    );
    expect(logged.rows).toEqual([{ alias: 'auto', model: 'alpha-large' }]);
  });

  it('REQ-527: a relay key asking for auto is a 403 with no route, hold or upstream attempt', async () => {
    const { key, vk } = await newKey({ allowedModels: ['auto', 'fast', 'smart'] });
    const res = await call(key, { model: 'auto' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'model_not_allowed' } });
    expect(res.headers['x-prism-route-reason']).toBeUndefined();
    expect(await rowsFor(vk.id)).toMatchObject([
      { provider: null, status: 403, error_code: 'model_not_allowed' },
    ]);
    expect(await usage(db.pool, vk.id)).toBeUndefined();
  });

  it('REQ-520: a relay key asking to stream gets a 400 with no upstream call, hold or log row', async () => {
    const { key, vk } = await newKey();
    expect(vk.policy).toMatchObject({ origin: 'relay', stream: false });
    const res = await call(key, { stream: true });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_request' } });
    expect(await rowsFor(vk.id)).toEqual([]);
    expect(await usage(db.pool, vk.id)).toBeUndefined();
  });
});

describe('retries with backoff for showcase keys (REQ-522)', () => {
  const SHOWCASE = {
    origin: 'showcase' as const,
    maxRetries: 2,
    semanticCache: false,
    stream: false,
  };
  const tried = () => attempts.map((a) => `${String(a['provider'])}:${String(a['outcome'])}`);

  it.each([
    ['down', { mode: 'down' }, 'unavailable'],
    ['rate limited', { mode: 'rate_limited' }, 'rate_limited'],
    ['slow', { latency_ms: 3_000 }, 'timeout'],
  ])(
    'REQ-522: with alpha %s, a showcase key tries alpha three times, then beta answers',
    async (_name, mode, outcome) => {
      await alpha.setMode(mode);
      const { key, vk } = await newKey({ policy: SHOWCASE });
      const res = await call(key);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['x-prism-fallback']).toBe('true');
      expect(tried()).toEqual([
        `alpha:${outcome}`,
        `alpha:${outcome}`,
        `alpha:${outcome}`,
        'beta:ok',
      ]);
      expect(attempts.map((a) => a['backoff_ms'])).toEqual([
        0,
        expect.any(Number),
        expect.any(Number),
        0,
      ]);
      expect((await rowsFor(vk.id))[0]).toMatchObject({
        status: 200,
        provider: 'beta',
        fallback: true,
      });
    },
    20_000,
  );

  it('REQ-522, REQ-128: a relay key with alpha down still makes one pass', async () => {
    await alpha.setMode({ mode: 'down' });
    const { key } = await newKey();
    expect((await call(key)).statusCode).toBe(200);
    expect(tried()).toEqual(['alpha:unavailable', 'beta:ok']);
  });
});
