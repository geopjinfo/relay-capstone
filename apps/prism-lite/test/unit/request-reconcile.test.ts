import { describe, expect, it } from 'vitest';
import { costMicros } from '../../src/domain/prices.js';
import { PRISM_ERRORS, errorType, type PrismErrorCode } from '../../src/domain/errors.js';
import {
  createGatewayService,
  type ChatRequest,
  type GatewayConfig,
} from '../../src/services/gateway-service.js';
import type { ResponseCache, Upstream } from '../../src/domain/ports.js';
import {
  failed,
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedUpstream,
  type FakeMeter,
} from '../support/fakes.js';

const CONFIG: GatewayConfig = {
  attemptTimeoutMs: 1_000,
  minAttemptMs: 100,
  defaultMaxTokens: 256,
  holdGraceMs: 30_000,
  cacheTtlMs: 60_000,
};

function request(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    apiKey: KEY,
    model: 'fast',
    messages: [{ content: 'hello there' }],
    maxTokens: 100,
    body: { messages: [{ role: 'user', content: 'hello there' }], temperature: 0 },
    deadlineMs: undefined,
    idempotencyKey: 'run-1:3',
    traceId: 'trace-abc',
    otelTraceId: undefined,
    ...over,
  };
}

function setup(upstream: Upstream, meter: FakeMeter = fakeMeter(), cache?: ResponseCache) {
  const log = memoryLog();
  const gateway = createGatewayService(CONFIG, {
    keys: fakeKeys(),
    meter,
    upstream,
    requests: log,
    log: { info: () => undefined, warn: () => undefined },
    newId: () => 'res-1',
    now: () => 0,
    ...(cache === undefined ? {} : { cache }),
  });
  return { gateway, log, meter };
}

describe('request log reconciliation fields (REQ-529)', () => {
  it('REQ-529: a paid call logs one attempt, no cache, and a settled charge equal to its cost', async () => {
    const { gateway, log } = setup(scriptedUpstream([ok()]));
    expect((await gateway.chat(request())).status).toBe(200);
    const cost = costMicros('alpha-small', 10, 5);
    expect(log.rows[0]).toMatchObject({
      cache: 'bypass',
      routeReason: null,
      attempts: 1,
      costMicros: cost,
      chargedMicros: cost,
      chargeStatus: 'settled',
    });
  });

  it('REQ-529: a fallback counts every attempt it made', async () => {
    const { gateway, log } = setup(scriptedUpstream([failed('unavailable'), ok()]));
    expect((await gateway.chat(request())).status).toBe(200);
    expect(log.rows[0]).toMatchObject({ attempts: 2, fallback: true, chargeStatus: 'settled' });
  });

  it('REQ-529: an upstream that fails every attempt is settled at nothing', async () => {
    const { gateway, log } = setup(
      scriptedUpstream([failed('unavailable'), failed('unavailable')]),
    );
    expect((await gateway.chat(request())).status).toBe(502);
    expect(log.rows[0]).toMatchObject({
      attempts: 2,
      costMicros: 0n,
      chargedMicros: 0n,
      chargeStatus: 'settled',
    });
  });

  it('REQ-529: a cacheable call logs a miss, then a hit with no attempts and no charge', async () => {
    const { gateway, log } = setup(
      // A relay key keeps only a finished JSON answer (REQ-422, D-2961).
      scriptedUpstream([ok(JSON.stringify({ a: 1 }))]),
      fakeMeter(),
      fakeCache(),
    );
    const allow = request({ cacheAllowed: true });
    await gateway.chat(allow);
    await gateway.chat(allow);
    expect(log.rows.map((r) => [r.cache, r.attempts, r.chargeStatus, r.chargedMicros])).toEqual([
      ['miss', 1, 'settled', costMicros('alpha-small', 10, 5)],
      ['hit', 0, 'none', 0n],
    ]);
  });

  it('REQ-529: a call the caller did not open to the cache is a bypass, even with a cache', async () => {
    const { gateway, log } = setup(scriptedUpstream([ok()]), fakeMeter(), fakeCache());
    await gateway.chat(request());
    expect(log.rows[0]?.cache).toBe('bypass');
  });

  it('REQ-529: a call refused before admission holds nothing and charges nothing', async () => {
    const { gateway, log } = setup(scriptedUpstream([]), fakeMeter('rate_limited'));
    expect((await gateway.chat(request())).status).toBe(429);
    expect(log.rows[0]).toMatchObject({ attempts: 0, chargedMicros: 0n, chargeStatus: 'none' });
  });

  it('REQ-529: a late settle keeps the true cost but logs no charge, so the totals agree', async () => {
    const { gateway, log } = setup(scriptedUpstream([ok()]), fakeMeter('admitted', false));
    expect((await gateway.chat(request())).status).toBe(200);
    expect(log.rows[0]).toMatchObject({
      costMicros: costMicros('alpha-small', 10, 5),
      chargedMicros: 0n,
      chargeStatus: 'expired',
    });
  });

  it('REQ-529: a settle that fails twice logs no charge, since the sweeper releases the hold', async () => {
    const { gateway, log } = setup(scriptedUpstream([ok()]), fakeMeter('admitted', 'throw'));
    expect((await gateway.chat(request())).status).toBe(200);
    expect(log.rows[0]).toMatchObject({ chargedMicros: 0n, chargeStatus: 'failed' });
    expect(log.rows[0]?.costMicros).toBeGreaterThan(0n);
  });

  it('REQ-529: a settle that commits but loses its reply is still logged as settled', async () => {
    const { gateway, log, meter } = setup(
      scriptedUpstream([ok()]),
      fakeMeter('admitted', 'lost-reply'),
    );
    expect((await gateway.chat(request())).status).toBe(200);
    expect(meter.settles).toHaveLength(2);
    const cost = costMicros('alpha-small', 10, 5);
    expect(log.rows[0]).toMatchObject({ chargedMicros: cost, chargeStatus: 'settled' });
  });

  it('REQ-529: a provider that reports more than the hold is charged the hold, and the log keeps both', async () => {
    const meter = fakeMeter();
    const { gateway, log } = setup(scriptedUpstream([ok('long', 10, 50_000)]), meter);
    expect((await gateway.chat(request())).status).toBe(200);
    const hold = meter.admits[0]?.holdMicros ?? -1n;
    const cost = costMicros('alpha-small', 10, 50_000);
    expect(cost).toBeGreaterThan(hold);
    expect(log.rows[0]).toMatchObject({
      costMicros: cost,
      chargedMicros: hold,
      chargeStatus: 'settled',
    });
  });

  it('REQ-529: a bug thrown mid-call is still logged with its settle', async () => {
    const meter = fakeMeter();
    const { gateway, log } = setup({ call: () => Promise.reject(new Error('boom')) }, meter);
    await expect(gateway.chat(request())).rejects.toThrow('boom');
    expect(log.rows[0]).toMatchObject({
      status: 500,
      attempts: 1,
      chargedMicros: 0n,
      chargeStatus: 'settled',
    });
  });
});

describe('error bodies carry an OpenAI-style type (REQ-529)', () => {
  const EXPECTED: Record<PrismErrorCode, string> = {
    invalid_request: 'invalid_request_error',
    invalid_api_key: 'authentication_error',
    budget_exhausted: 'insufficient_quota',
    model_not_allowed: 'permission_error',
    rate_limited: 'rate_limit_error',
    upstream_rejected: 'invalid_request_error',
    upstream_unavailable: 'server_error',
    upstream_rate_limited: 'rate_limit_error',
    upstream_timeout: 'server_error',
    deadline_exceeded: 'server_error',
  };

  it('REQ-529: every error code maps to a type', () => {
    const isCode = (k: string): k is PrismErrorCode => Object.hasOwn(PRISM_ERRORS, k);
    for (const code of Object.keys(PRISM_ERRORS).filter(isCode)) {
      expect(errorType(code), code).toBe(EXPECTED[code]);
    }
    expect(errorType('not_found')).toBe('not_found_error');
    expect(errorType('request_too_large')).toBe('invalid_request_error');
    expect(errorType('internal')).toBe('server_error');
  });

  it('REQ-529: a refused call answers with code, type and message', async () => {
    const { gateway } = setup(scriptedUpstream([]), fakeMeter('budget_exhausted'));
    const reply = await gateway.chat(request());
    expect(reply.body).toEqual({
      error: {
        code: 'budget_exhausted',
        type: 'insufficient_quota',
        message: 'monthly budget exhausted',
      },
    });
  });
});
