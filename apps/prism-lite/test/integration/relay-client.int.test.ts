// Relay's own provider client against a running Prism-lite: the config-only plug-in (REQ-121).
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenAiCompatibleProvider } from '@relay/clients';
import { UpstreamError, type AiRequest } from '@relay/engine';
import { buildApp } from '../../src/app.js';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { createCacheRepository } from '../../src/repositories/cache-repository.js';
import { createKeyRepository } from '../../src/repositories/key-repository.js';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { PrismFastify } from '../../src/routes/chat-routes.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import { startMockProvider, type MockProvider } from '../support/mock-providers.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let alpha: MockProvider;
let beta: MockProvider;
let app: PrismFastify;
let baseUrl: string;

beforeAll(async () => {
  [db, alpha, beta] = await Promise.all([
    createPrismDb(),
    startMockProvider('alpha'),
    startMockProvider('beta'),
  ]);
  const gateway = createGatewayService(
    {
      attemptTimeoutMs: 2_000,
      minAttemptMs: 100,
      defaultMaxTokens: 64,
      holdGraceMs: 30_000,
      // Only a call with a step key and a phase takes part, so the other tests here never do.
      answerReplay: true,
    },
    {
      keys: createKeyRepository(db.wide),
      cache: createCacheRepository(db.wide),
      meter: createMeterRepository(db.wide),
      upstream: createUpstreamClient({
        baseUrls: { alpha: alpha.baseUrl, beta: beta.baseUrl },
        apiKey: 'mock-key',
        maxResponseBytes: 1_048_576,
      }),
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
  baseUrl = `http://127.0.0.1:${String(addr.port)}/v1`;
}, 60_000);

afterAll(async () => {
  await app.close();
  await Promise.all([alpha.stop(), beta.stop()]);
  await db.drop();
});

const REQ: AiRequest = {
  model: 'fast',
  messages: [{ role: 'user', content: 'classify this ticket' }],
  temperature: 0,
  maxTokens: 64,
  deadlineMs: 5_000,
};

async function provider(over: Parameters<PrismDb['seedKey']>[1] = {}) {
  const key = `pk_${randomUUID()}`;
  await db.seedKey(key, over);
  return new OpenAiCompatibleProvider({ baseUrl, apiKey: key, maxResponseBytes: 1_048_576 });
}

async function failure(p: OpenAiCompatibleProvider): Promise<UpstreamError> {
  try {
    await p.complete(REQ, new AbortController().signal);
  } catch (err) {
    if (err instanceof UpstreamError) return err;
    throw err;
  }
  throw new Error('call succeeded');
}

describe('Relay through Prism-lite', () => {
  it('REQ-121: the x-prism headers reach the AiResponse meta Relay writes into attempts', async () => {
    await Promise.all([alpha.setMode({}), beta.setMode({})]);
    const res = await (await provider()).complete(REQ, new AbortController().signal);
    expect(res.model).toBe('alpha-small');
    expect(res.finishReason).toBe('stop');
    expect(res.meta).toMatchObject({
      'x-prism-provider': 'alpha',
      'x-prism-fallback': 'false',
      'x-prism-cache': 'miss',
    });
    expect(res.meta?.['x-prism-cost-usd']).toMatch(/^\d+\.\d{6}$/);
  });

  it('REQ-419: with step headers on, the log row carries the step key and the run trace id', async () => {
    await Promise.all([alpha.setMode({}), beta.setMode({})]);
    const key = `pk_${randomUUID()}`;
    await db.seedKey(key);
    const linked = new OpenAiCompatibleProvider({
      baseUrl,
      apiKey: key,
      maxResponseBytes: 1_048_576,
      stepHeaders: true,
    });
    const stepKey = `run_${randomUUID()}:2`;
    await linked.complete(
      { ...REQ, stepKey, traceId: 'b'.repeat(32) },
      new AbortController().signal,
    );
    const rows = await db.wide.query<{ idempotency_key: string; trace_id: string }>(
      'SELECT idempotency_key, trace_id FROM prism.requests WHERE idempotency_key = $1',
      [stepKey],
    );
    expect(rows.rows).toEqual([{ idempotency_key: stepKey, trace_id: 'b'.repeat(32) }]);
  });

  it('REQ-570: a retried step gets its finished answer back with x-prism-replay in the meta, and its repair is never answered with it', async () => {
    await Promise.all([alpha.setMode({}), beta.setMode({})]);
    const key = `pk_${randomUUID()}`;
    await db.seedKey(key);
    const linked = new OpenAiCompatibleProvider({
      baseUrl,
      apiKey: key,
      maxResponseBytes: 1_048_576,
      stepHeaders: true,
    });
    const stepKey = `run_${randomUUID()}:4`;
    const signal = new AbortController().signal;
    const first = await linked.complete({ ...REQ, stepKey, callPhase: 'first' }, signal);
    expect(first.meta?.['x-prism-replay']).toBeUndefined();
    // The worker died before its checkpoint; the retry asks again under the same step key.
    const again = await linked.complete({ ...REQ, stepKey, callPhase: 'first' }, signal);
    expect(again.text).toBe(first.text);
    expect(again.usage).toEqual(first.usage);
    expect(again.meta).toMatchObject({ 'x-prism-replay': 'true', 'x-prism-cost-usd': '0.000000' });
    const repair = await linked.complete({ ...REQ, stepKey, callPhase: 'repair' }, signal);
    expect(repair.meta?.['x-prism-replay']).toBeUndefined();
    const rows = await db.wide.query<{ attempts: number; cost_micros: string }>(
      `SELECT attempts, cost_micros::text AS cost_micros FROM prism.requests
       WHERE idempotency_key = $1 ORDER BY created_at, id`,
      [stepKey],
    );
    // Two provider calls for three requests: the replay made none and cost nothing.
    expect(rows.rows.map((r) => r.attempts)).toEqual([1, 0, 1]);
    expect(rows.rows[1]?.cost_micros).toBe('0');
  });

  it('REQ-125: with alpha down, beta answers and Relay sees x-prism-fallback true', async () => {
    await Promise.all([alpha.setMode({ mode: 'down' }), beta.setMode({})]);
    const res = await (await provider()).complete(REQ, new AbortController().signal);
    expect(res.model).toBe('beta-small');
    expect(res.meta).toMatchObject({ 'x-prism-provider': 'beta', 'x-prism-fallback': 'true' });
  });

  it('REQ-122: Relay treats a bad key, a refused alias and an empty budget as permanent', async () => {
    await Promise.all([alpha.setMode({}), beta.setMode({})]);
    const bad = new OpenAiCompatibleProvider({
      baseUrl,
      apiKey: 'pk_nobody',
      maxResponseBytes: 1_048_576,
    });
    expect((await failure(bad)).class).toBe('permanent');
    const fastOnly = await provider({ allowedModels: ['smart'] });
    expect((await failure(fastOnly)).class).toBe('permanent');
    const broke = await provider({ monthlyBudgetMicros: 0n });
    expect((await failure(broke)).class).toBe('permanent');
  });

  it('REQ-122, D-236: a rate limit is the one key error Relay retries', async () => {
    const p = await provider({ rpmLimit: 1 });
    await p.complete(REQ, new AbortController().signal).catch(() => undefined);
    expect((await failure(p)).class).toBe('transient');
  });

  it('REQ-128: the deadline header bounds Prism-lite, so it answers before Relay gives up', async () => {
    await Promise.all([alpha.setMode({ latency_ms: 3_000 }), beta.setMode({ latency_ms: 3_000 })]);
    const p = await provider();
    let err: UpstreamError | undefined;
    try {
      // 2000 ms deadline: Relay sends 1750, alpha's attempt gets all of it, beta isn't started.
      await p.complete({ ...REQ, deadlineMs: 2_000 }, new AbortController().signal);
    } catch (e) {
      if (e instanceof UpstreamError) err = e;
    }
    await Promise.all([alpha.setMode({}), beta.setMode({})]);
    // A 504 from Prism-lite, not Relay's own timer firing.
    expect(err?.status).toBe(504);
    expect(err?.class).toBe('transient');
  });
});
