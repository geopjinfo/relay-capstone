import { describe, expect, it } from 'vitest';
import { costMicros, holdMicros } from '../../src/domain/prices.js';
import { chainFor } from '../../src/domain/aliases.js';
import {
  createGatewayService,
  type ChatRequest,
  type GatewayConfig,
} from '../../src/services/gateway-service.js';
import type { VirtualKey } from '../../src/domain/keys.js';
import type { Upstream, UpstreamResult } from '../../src/domain/ports.js';
import {
  failed,
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  okNoUsage,
  scriptedUpstream,
  VKEY,
  type FakeCache,
  type FakeMeter,
} from '../support/fakes.js';

const CONFIG: GatewayConfig = {
  attemptTimeoutMs: 1_000,
  minAttemptMs: 100,
  defaultMaxTokens: 256,
  holdGraceMs: 30_000,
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

function setup(
  upstream: Upstream,
  meter: FakeMeter = fakeMeter(),
  clock = { t: 0 },
  log: ReturnType<typeof memoryLog> = memoryLog(),
) {
  const warnings: string[] = [];
  const gateway = createGatewayService(CONFIG, {
    keys: fakeKeys(),
    meter,
    upstream,
    requests: log,
    log: { warn: (_f, msg) => warnings.push(msg), info: () => undefined },
    newId: () => 'res-1',
    now: () => clock.t,
  });
  return { gateway, log, warnings, meter };
}

function errorCode(body: unknown): unknown {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const e: unknown = body.error;
  return typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
}

describe('gateway: keys and limits', () => {
  it.each([
    ['missing', undefined],
    ['unknown', 'pk_nobody_0123456789abcdef0123456789ab'],
  ])('REQ-122: a %s key is a 401 and never reaches the meter', async (_name, apiKey) => {
    const up = scriptedUpstream([]);
    const { gateway, meter, log } = setup(up);
    const reply = await gateway.chat(request({ apiKey }));
    expect([reply.status, errorCode(reply.body)]).toEqual([401, 'invalid_api_key']);
    expect(meter.admits).toHaveLength(0);
    expect(up.calls).toHaveLength(0);
    expect(log.rows[0]).toMatchObject({ keyId: null, status: 401, errorCode: 'invalid_api_key' });
  });

  it('REQ-122: a disabled key looks the same as an unknown one', async () => {
    const log = memoryLog();
    const gateway = createGatewayService(CONFIG, {
      keys: fakeKeys({ [KEY]: { ...VKEY, enabled: false } }),
      meter: fakeMeter(),
      upstream: scriptedUpstream([]),
      requests: log,
      log: { warn: () => undefined, info: () => undefined },
      newId: () => 'r',
      now: () => 0,
    });
    const reply = await gateway.chat(request());
    expect([reply.status, errorCode(reply.body)]).toEqual([401, 'invalid_api_key']);
  });

  it.each(['alpha-small', 'gpt-4o', 'toString'])(
    'REQ-122: model %s is a 403, since only allowed aliases route',
    async (model) => {
      const { gateway, meter } = setup(scriptedUpstream([]));
      const reply = await gateway.chat(request({ model }));
      expect([reply.status, errorCode(reply.body)]).toEqual([403, 'model_not_allowed']);
      expect(meter.admits).toHaveLength(0);
    },
  );

  it('REQ-122: an alias the key does not allow is a 403', async () => {
    const log = memoryLog();
    const gateway = createGatewayService(CONFIG, {
      keys: fakeKeys({ [KEY]: { ...VKEY, allowedModels: ['fast'] } }),
      meter: fakeMeter(),
      upstream: scriptedUpstream([]),
      requests: log,
      log: { warn: () => undefined, info: () => undefined },
      newId: () => 'r',
      now: () => 0,
    });
    expect((await gateway.chat(request({ model: 'smart' }))).status).toBe(403);
  });

  it('REQ-124: a rate limit is a 429 with Retry-After, and nothing is called or settled', async () => {
    const up = scriptedUpstream([]);
    const { gateway, meter } = setup(up, fakeMeter('rate_limited'));
    const reply = await gateway.chat(request());
    expect(reply.status).toBe(429);
    expect(reply.headers['retry-after']).toBe('12');
    expect(errorCode(reply.body)).toBe('rate_limited');
    expect(up.calls).toHaveLength(0);
    expect(meter.settles).toHaveLength(0);
  });

  it('REQ-123: an exhausted budget is a 402', async () => {
    const { gateway, meter } = setup(scriptedUpstream([]), fakeMeter('budget_exhausted'));
    const reply = await gateway.chat(request());
    expect([reply.status, errorCode(reply.body)]).toEqual([402, 'budget_exhausted']);
    expect(meter.settles).toHaveLength(0);
  });

  it('REQ-123: holds the chain price at max_tokens, defaulting it, for the deadline plus grace', async () => {
    const { gateway, meter } = setup(scriptedUpstream([ok(), ok()]));
    await gateway.chat(request({ maxTokens: undefined, deadlineMs: 1_500 }));
    await gateway.chat(request({ maxTokens: 100 }));
    const chain = chainFor('fast') ?? [];
    expect(meter.admits[0]).toEqual({
      reservationId: 'res-1',
      holdMicros: holdMicros(chain, 4, 256),
      holdForMs: 1_500 + 30_000,
    });
    // No deadline header: every target may take its full attempt timeout.
    expect(meter.admits[1]?.holdForMs).toBe(2 * 1_000 + 30_000);
  });
});

describe('gateway: routing', () => {
  it('REQ-121, REQ-126: answers from the first target with the x-prism headers and the true cost', async () => {
    const up = scriptedUpstream([ok('hi', 10, 5)]);
    const { gateway, meter, log } = setup(up);
    const reply = await gateway.chat(request());
    const cost = costMicros('alpha-small', 10, 5);
    expect(reply.status).toBe(200);
    expect(reply.headers).toEqual({
      'x-prism-provider': 'alpha',
      'x-prism-fallback': 'false',
      'x-prism-cost-usd': '0.000005',
      'x-prism-cache': 'miss',
    });
    expect(up.calls[0]?.target).toEqual({ provider: 'alpha', model: 'alpha-small' });
    // The caller's fields pass through, with max_tokens set.
    expect(up.calls[0]?.body).toMatchObject({ temperature: 0, max_tokens: 100 });
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: cost }]);
    expect(log.rows[0]).toMatchObject({
      keyId: 'k1',
      alias: 'fast',
      provider: 'alpha',
      model: 'alpha-small',
      status: 200,
      promptTokens: 10,
      completionTokens: 5,
      costMicros: cost,
      fallback: false,
      idempotencyKey: 'run-1:3',
      traceId: 'trace-abc',
    });
  });

  it('REQ-121: passes the upstream body, finish_reason included, through unchanged', async () => {
    const result = ok();
    const { gateway } = setup(scriptedUpstream([result]));
    const reply = await gateway.chat(request());
    expect(reply.body).toBe(result.kind === 'ok' ? result.body : undefined);
  });

  it.each(['rate_limited', 'unavailable', 'timeout'] as const)(
    'REQ-125: on %s it fails over to beta once, at once',
    async (failure) => {
      const up = scriptedUpstream([failed(failure), ok()]);
      const { gateway, log } = setup(up);
      const reply = await gateway.chat(request());
      expect(reply.status).toBe(200);
      expect(reply.headers['x-prism-provider']).toBe('beta');
      expect(reply.headers['x-prism-fallback']).toBe('true');
      expect(up.calls.map((c) => c.target.provider)).toEqual(['alpha', 'beta']);
      expect(log.rows[0]).toMatchObject({ provider: 'beta', model: 'beta-small', fallback: true });
    },
  );

  it('REQ-128: makes one pass; when every target fails it returns the last error and charges 0', async () => {
    const up = scriptedUpstream([failed('unavailable'), failed('timeout')]);
    const { gateway, meter, log } = setup(up);
    const reply = await gateway.chat(request());
    expect([reply.status, errorCode(reply.body)]).toEqual([504, 'upstream_timeout']);
    expect(up.calls).toHaveLength(2);
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: 0n }]);
    expect(log.rows[0]).toMatchObject({
      status: 504,
      errorCode: 'upstream_timeout',
      costMicros: 0n,
    });
  });

  it('REQ-128: a 429 from every target is a 429, so Relay backs off', async () => {
    const { gateway } = setup(
      scriptedUpstream([failed('rate_limited', 429), failed('rate_limited', 429)]),
    );
    const reply = await gateway.chat(request());
    expect([reply.status, errorCode(reply.body)]).toEqual([429, 'upstream_rate_limited']);
  });

  it('REQ-128: an upstream 4xx is a permanent 422 and does not fail over', async () => {
    const up = scriptedUpstream([failed('rejected', 400), ok()]);
    const { gateway, meter } = setup(up);
    const reply = await gateway.chat(request());
    expect([reply.status, errorCode(reply.body)]).toEqual([422, 'upstream_rejected']);
    expect(up.calls).toHaveLength(1);
    expect(meter.settles).toHaveLength(1);
  });

  it('REQ-128: bounds each attempt by what is left of the deadline', async () => {
    const clock = { t: 0 };
    const up = scriptedUpstream(
      [failed('timeout'), ok()],
      (ms) => {
        clock.t += ms;
      },
      700,
    );
    const { gateway } = setup(up, fakeMeter(), clock);
    const reply = await gateway.chat(request({ deadlineMs: 1_200 }));
    expect(reply.status).toBe(200);
    expect(up.calls.map((c) => c.timeoutMs)).toEqual([1_000, 500]);
  });

  it('REQ-128: gives each attempt whole milliseconds on a fractional clock', async () => {
    const clock = { t: 0.25 };
    const up = scriptedUpstream(
      [failed('timeout'), ok()],
      (ms) => {
        clock.t += ms;
      },
      700.4,
    );
    const { gateway } = setup(up, fakeMeter(), clock);
    await gateway.chat(request({ deadlineMs: 1_200 }));
    expect(up.calls.map((c) => c.timeoutMs)).toEqual([1_000, 499]);
  });

  it('REQ-128: an attempt that cannot fit the deadline is not started', async () => {
    const clock = { t: 0 };
    const up = scriptedUpstream(
      [failed('timeout'), ok()],
      (ms) => {
        clock.t += ms;
      },
      950,
    );
    const { gateway, meter } = setup(up, fakeMeter(), clock);
    const reply = await gateway.chat(request({ deadlineMs: 1_000 }));
    // 50 ms left is under the 100 ms floor, so beta is never called.
    expect(up.calls).toHaveLength(1);
    expect([reply.status, errorCode(reply.body)]).toEqual([504, 'upstream_timeout']);
    expect(meter.settles).toHaveLength(1);
  });

  it.each([0, 50, 99])(
    'REQ-128: a %i ms deadline is deadline_exceeded before any rate slot, hold or call',
    async (deadlineMs) => {
      const up = scriptedUpstream([]);
      const { gateway, meter } = setup(up);
      const reply = await gateway.chat(request({ deadlineMs }));
      expect([reply.status, errorCode(reply.body)]).toEqual([504, 'deadline_exceeded']);
      expect(up.calls).toHaveLength(0);
      expect(meter.admits).toHaveLength(0);
      expect(meter.settles).toHaveLength(0);
    },
  );

  it('REQ-129: a huge deadline header is capped at one full pass for the hold', async () => {
    const { gateway, meter } = setup(scriptedUpstream([ok()]));
    await gateway.chat(request({ deadlineMs: 9_999_999_999_999 }));
    expect(meter.admits[0]?.holdForMs).toBe(2 * 1_000 + 30_000);
  });

  it('REQ-128: never dedupes: the same Idempotency-Key calls upstream again', async () => {
    const up = scriptedUpstream([ok('first'), ok('second')]);
    const { gateway } = setup(up);
    await gateway.chat(request());
    await gateway.chat(request());
    expect(up.calls).toHaveLength(2);
  });

  it('REQ-129: a late settle is logged and the answer still goes back', async () => {
    const { gateway, warnings } = setup(scriptedUpstream([ok()]), fakeMeter('admitted', false));
    const reply = await gateway.chat(request());
    expect(reply.status).toBe(200);
    expect(warnings).toEqual(['late settle: reservation already expired']);
  });

  it('REQ-126: a 200 without usable usage is charged the whole hold, tokens unknown', async () => {
    const { gateway, meter, log } = setup(scriptedUpstream([okNoUsage()]));
    const reply = await gateway.chat(request());
    const hold = meter.admits[0]?.holdMicros;
    expect(reply.status).toBe(200);
    expect(meter.settles[0]?.actualMicros).toBe(hold);
    expect(log.rows[0]).toMatchObject({
      costMicros: hold,
      promptTokens: null,
      completionTokens: null,
    });
  });

  it('REQ-129: a settle that throws is logged and the paid answer still goes back', async () => {
    const meter = fakeMeter('admitted', 'throw');
    const { gateway, warnings, log } = setup(scriptedUpstream([ok()]), meter);
    const reply = await gateway.chat(request());
    expect(reply.status).toBe(200);
    expect(warnings).toEqual([
      'settle failed; retrying once',
      'settle failed; the sweeper will expire the hold',
    ]);
    // Tried twice; the log keeps the true cost even though the key won't be charged it.
    expect(meter.settles).toHaveLength(2);
    expect(log.rows[0]?.status).toBe(200);
    expect(log.rows[0]?.costMicros).toBeGreaterThan(0n);
  });

  it('REQ-129: a settle that fails once is retried and charges normally', async () => {
    const meter = fakeMeter('admitted', 'throw-once');
    const { gateway, warnings } = setup(scriptedUpstream([ok()]), meter);
    expect((await gateway.chat(request())).status).toBe(200);
    expect(meter.settles).toHaveLength(2);
    expect(meter.settles[1]?.actualMicros).toBeGreaterThan(0n);
    // The first error is kept at warn so a flaky meter shows up before the sweeper hides it (#430).
    expect(warnings).toEqual(['settle failed; retrying once']);
  });

  it('REQ-126: a request log that fails to write never turns a 200 into a 500', async () => {
    const failing = { rows: [], write: () => Promise.reject(new Error('db gone')) };
    const { gateway, warnings } = setup(scriptedUpstream([ok()]), fakeMeter(), { t: 0 }, failing);
    const reply = await gateway.chat(request());
    expect(reply.status).toBe(200);
    expect(warnings).toEqual(['request log write failed']);
  });

  it('REQ-129: an upstream that throws still settles the hold at 0 and rethrows', async () => {
    const meter = fakeMeter();
    const { gateway, log } = setup({ call: () => Promise.reject(new Error('boom')) }, meter);
    await expect(gateway.chat(request())).rejects.toThrow('boom');
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: 0n }]);
    expect(log.rows[0]).toMatchObject({ status: 500, errorCode: 'internal', costMicros: 0n });
  });
});

describe('gateway: exact-match cache (REQ-280)', () => {
  const TTL = 60_000;
  // A finished answer a Relay run key may keep: its ai steps answer a JSON object (REQ-422).
  const OBJECT = JSON.stringify({ a: 1 });
  // Built, not written out, so the secret scan doesn't read a test key as a real one.
  const KEY2 = 'pk_test_' + 'f'.repeat(32);
  function cached(
    up: Upstream,
    cache: FakeCache,
    ttl = TTL,
    meter: FakeMeter = fakeMeter(),
    keys = fakeKeys(),
  ) {
    const log = memoryLog();
    const warnings: string[] = [];
    const gateway = createGatewayService(
      { ...CONFIG, cacheTtlMs: ttl },
      {
        keys,
        meter,
        upstream: up,
        requests: log,
        cache,
        log: { warn: (_f, msg) => warnings.push(msg), info: () => undefined },
        newId: () => 'res-1',
        now: () => 0,
      },
    );
    return { gateway, log, meter, warnings };
  }

  it('REQ-280: an allowed temperature-0 call is stored on a miss and served on the next identical call without upstream or budget', async () => {
    const up = scriptedUpstream([ok(OBJECT, 10, 5)]);
    const cache = fakeCache();
    const { gateway, log, meter } = cached(up, cache);
    const first = await gateway.chat(request({ cacheAllowed: true }));
    expect(first.headers['x-prism-cache']).toBe('miss');
    expect(cache.puts.map((p) => p.ttlMs)).toEqual([TTL]);
    expect(cache.puts[0]?.entryHash).toMatch(/^[0-9a-f]{64}$/);
    const second = await gateway.chat(request({ cacheAllowed: true, idempotencyKey: 'run-2:3' }));
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.headers).toEqual({
      'x-prism-provider': 'alpha',
      'x-prism-fallback': 'false',
      'x-prism-cost-usd': '0.000000',
      'x-prism-cache': 'hit',
    });
    // One upstream call and one hold: the hit spent neither.
    expect(up.calls).toHaveLength(1);
    expect(meter.admits).toHaveLength(1);
    expect(log.rows.map((r) => [r.cacheHit, r.costMicros, r.provider, r.model])).toEqual([
      [false, costMicros('alpha-small', 10, 5), 'alpha', 'alpha-small'],
      [true, 0n, 'alpha', 'alpha-small'],
    ]);
    expect(log.rows[1]).toMatchObject({
      promptTokens: 10,
      completionTokens: 5,
      idempotencyKey: 'run-2:3',
    });
  });

  it('REQ-422: a repair-phase call is never answered from the exact cache, nor stored in it', async () => {
    const up = scriptedUpstream([ok(OBJECT), ok(OBJECT)]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache);
    await gateway.chat(
      request({ cacheAllowed: true, idempotencyKey: 'run-1:3', callPhase: 'first' }),
    );
    expect(cache.puts).toHaveLength(1);
    const repair = await gateway.chat(
      request({ cacheAllowed: true, idempotencyKey: 'run-2:3', callPhase: 'repair' }),
    );
    expect(repair.headers['x-prism-cache']).toBe('miss');
    expect(up.calls).toHaveLength(2);
    expect(cache.puts).toHaveLength(1);
  });

  function finishedWith(content: string, finishReason: string): UpstreamResult {
    return {
      kind: 'ok',
      body: {
        id: 'cmpl-1',
        object: 'chat.completion',
        choices: [
          { index: 0, message: { role: 'assistant', content }, finish_reason: finishReason },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
      usage: { prompt: 10, completion: 5 },
    };
  }
  // Showcase, not external: an external key needs the PRISM_EXTERNAL_KEYS flag, off in this setup.
  const nonRelayKeys = () =>
    fakeKeys({ [KEY]: { ...VKEY, policy: { ...VKEY.policy, origin: 'showcase' } } });

  it.each(['length', 'content_filter'])(
    'REQ-422: a built-in alias answer cut at %s is returned but not stored',
    async (reason) => {
      const up = scriptedUpstream([finishedWith(OBJECT, reason), finishedWith(OBJECT, reason)]);
      const cache = fakeCache();
      const { gateway } = cached(up, cache);
      const first = await gateway.chat(request({ cacheAllowed: true }));
      expect(first.status).toBe(200);
      expect(cache.puts).toHaveLength(0);
      const second = await gateway.chat(request({ cacheAllowed: true }));
      expect(second.headers['x-prism-cache']).toBe('miss');
      expect(up.calls).toHaveLength(2);
    },
  );

  it('REQ-422: a relay key answer in prose on a built-in alias is returned but not stored', async () => {
    const up = scriptedUpstream([ok('Sure, here you go'), ok('Sure, here you go')]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache);
    const first = await gateway.chat(request({ cacheAllowed: true }));
    expect(first.status).toBe(200);
    expect(cache.puts).toHaveLength(0);
    await gateway.chat(request({ cacheAllowed: true }));
    expect(up.calls).toHaveLength(2);
  });

  it('REQ-422: a relay key answer that stopped with a JSON object is stored and served', async () => {
    const up = scriptedUpstream([ok(OBJECT), ok(OBJECT)]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache);
    await gateway.chat(request({ cacheAllowed: true }));
    const second = await gateway.chat(request({ cacheAllowed: true }));
    expect(second.headers['x-prism-cache']).toBe('hit');
    expect(up.calls).toHaveLength(1);
  });

  it.each(['42', 'null', '"text"'])(
    'REQ-422: a relay key answer that parses to a scalar (%s) is not stored',
    async (content) => {
      const up = scriptedUpstream([ok(content)]);
      const cache = fakeCache();
      const { gateway } = cached(up, cache);
      const first = await gateway.chat(request({ cacheAllowed: true }));
      expect(first.status).toBe(200);
      expect(cache.puts).toHaveLength(0);
    },
  );

  it('REQ-422: a relay key answer that is a JSON array is stored', async () => {
    const up = scriptedUpstream([ok('[1,2]'), ok('[1,2]')]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache);
    await gateway.chat(request({ cacheAllowed: true }));
    const second = await gateway.chat(request({ cacheAllowed: true }));
    expect(second.headers['x-prism-cache']).toBe('hit');
    expect(up.calls).toHaveLength(1);
  });

  it('REQ-422: a non-relay key answer cut at length is not stored', async () => {
    const up = scriptedUpstream([finishedWith('plain words', 'length')]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache, TTL, fakeMeter(), nonRelayKeys());
    const first = await gateway.chat(request({ cacheAllowed: true }));
    expect(first.status).toBe(200);
    expect(cache.puts).toHaveLength(0);
  });

  it('REQ-422: a non-relay key keeps a finished plain-text answer without response_format', async () => {
    const up = scriptedUpstream([ok('plain words'), ok('plain words')]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache, TTL, fakeMeter(), nonRelayKeys());
    await gateway.chat(request({ cacheAllowed: true }));
    const second = await gateway.chat(request({ cacheAllowed: true }));
    expect(second.headers['x-prism-cache']).toBe('hit');
    expect(up.calls).toHaveLength(1);
  });

  it('REQ-422: a cache scope keeps a shared key apart per tenant, and a malformed one turns the cache off', async () => {
    const up = scriptedUpstream([ok(OBJECT), ok(OBJECT), ok(OBJECT), ok(OBJECT)]);
    const cache = fakeCache();
    const { gateway } = cached(up, cache);
    const as = (cacheScope: string | null, idempotencyKey: string) =>
      gateway.chat(request({ cacheAllowed: true, cacheScope, idempotencyKey }));
    expect((await as('ws_a', 'run-1:1')).headers['x-prism-cache']).toBe('miss');
    expect((await as('ws_b', 'run-2:1')).headers['x-prism-cache']).toBe('miss');
    expect((await as('ws_a', 'run-3:1')).headers['x-prism-cache']).toBe('hit');
    expect(cache.puts).toHaveLength(2);
    await as(null, 'run-4:1');
    expect(up.calls).toHaveLength(3);
    expect(cache.puts).toHaveLength(2);
  });

  it('REQ-280: no cache without the caller opting in, above temperature 0, with the TTL at 0, or for a different prompt', async () => {
    const cases: [string, Partial<ChatRequest>, number][] = [
      ['not allowed', { cacheAllowed: false }, TTL],
      [
        'temperature 0.7',
        {
          cacheAllowed: true,
          body: { messages: [{ role: 'user', content: 'hello there' }], temperature: 0.7 },
        },
        TTL,
      ],
      [
        'temperature unset',
        { cacheAllowed: true, body: { messages: [{ role: 'user', content: 'hello there' }] } },
        TTL,
      ],
      ['ttl 0', { cacheAllowed: true }, 0],
    ];
    for (const [name, over, ttl] of cases) {
      const up = scriptedUpstream([ok(), ok()]);
      const cache = fakeCache();
      const { gateway } = cached(up, cache, ttl);
      await gateway.chat(request(over));
      const again = await gateway.chat(request(over));
      // Never written and never read.
      expect([
        name,
        again.headers['x-prism-cache'],
        up.calls.length,
        cache.puts.length,
        cache.gets.length,
      ]).toEqual([name, 'miss', 2, 0, 0]);
    }
    // Same everything but the prompt, max_tokens or the alias: a different entry.
    const up = scriptedUpstream([ok(OBJECT), ok(OBJECT), ok(OBJECT), ok(OBJECT)]);
    const { gateway } = cached(up, fakeCache());
    await gateway.chat(request({ cacheAllowed: true }));
    const otherPrompt = await gateway.chat(
      request({
        cacheAllowed: true,
        body: { messages: [{ role: 'user', content: 'hello there!' }], temperature: 0 },
      }),
    );
    const otherMax = await gateway.chat(request({ cacheAllowed: true, maxTokens: 101 }));
    const otherAlias = await gateway.chat(request({ cacheAllowed: true, model: 'smart' }));
    expect([otherPrompt, otherMax, otherAlias].map((r) => r.headers['x-prism-cache'])).toEqual([
      'miss',
      'miss',
      'miss',
    ]);
    expect(up.calls).toHaveLength(4);
  });

  it('REQ-280: the same body with its fields in another order is the same entry', async () => {
    const up = scriptedUpstream([ok(OBJECT)]);
    const { gateway } = cached(up, fakeCache());
    await gateway.chat(request({ cacheAllowed: true }));
    const reordered = await gateway.chat(
      request({
        cacheAllowed: true,
        body: { temperature: 0, messages: [{ content: 'hello there', role: 'user' }] },
      }),
    );
    expect(reordered.headers['x-prism-cache']).toBe('hit');
    expect(up.calls).toHaveLength(1);
  });

  it("REQ-280: a key never reads another key's entry, and a disabled key gets a 401 before the cache", async () => {
    // The fake looks up by hash alone, so only the gateway's key scoping keeps the keys apart.
    const cache = fakeCache();
    const up = scriptedUpstream([ok(OBJECT), ok(OBJECT)]);
    const keys = fakeKeys({ [KEY]: VKEY, [KEY2]: { ...VKEY, id: 'k2' } });
    const { gateway } = cached(up, cache, TTL, fakeMeter(), keys);
    await gateway.chat(request({ cacheAllowed: true }));
    const other = await gateway.chat(request({ cacheAllowed: true, apiKey: KEY2 }));
    expect(other.headers['x-prism-cache']).toBe('miss');
    expect(up.calls).toHaveLength(2);
    expect(new Set(cache.puts.map((p) => p.entryHash)).size).toBe(2);

    const disabled = fakeKeys({ [KEY]: VKEY, [KEY2]: { ...VKEY, enabled: false } });
    const denyCache = fakeCache();
    const { gateway: denying } = cached(
      scriptedUpstream([ok(OBJECT)]),
      denyCache,
      TTL,
      fakeMeter(),
      disabled,
    );
    await denying.chat(request({ cacheAllowed: true }));
    const denied = await denying.chat(request({ cacheAllowed: true, apiKey: KEY2 }));
    expect(denied.status).toBe(401);
    expect(denyCache.gets).toHaveLength(1);
  });

  it('REQ-280: a failed read is logged and served as a paid miss', async () => {
    const up = scriptedUpstream([ok(OBJECT, 10, 5)]);
    const { gateway, warnings } = cached(up, fakeCache('get'));
    const reply = await gateway.chat(request({ cacheAllowed: true }));
    expect([reply.status, reply.headers['x-prism-cache']]).toEqual([200, 'miss']);
    expect(up.calls).toHaveLength(1);
    expect(warnings).toEqual(['cache read failed']);
  });

  it('REQ-280: a failed store is logged and the paid answer still goes back', async () => {
    const up = scriptedUpstream([ok(OBJECT, 10, 5)]);
    const { gateway, warnings } = cached(up, fakeCache('put'));
    const reply = await gateway.chat(request({ cacheAllowed: true }));
    expect([reply.status, reply.headers['x-prism-cache']]).toEqual([200, 'miss']);
    expect(warnings).toEqual(['cache write failed']);
  });
});

describe('gateway: retries with backoff for showcase keys', () => {
  const SHOWCASE = {
    ...VKEY,
    policy: { origin: 'showcase' as const, maxRetries: 2, semanticCache: false, stream: false },
  };
  const RETRY: GatewayConfig = { ...CONFIG, retryBaseMs: 100, retryCapMs: 300 };

  function retrySetup(
    results: Parameters<typeof scriptedUpstream>[0],
    key: VirtualKey = SHOWCASE,
    random = 1,
  ) {
    const clock = { t: 0 };
    const up = scriptedUpstream(results, (ms) => (clock.t += ms), 10);
    const waits: number[] = [];
    const infos: Record<string, unknown>[] = [];
    const gateway = createGatewayService(RETRY, {
      keys: fakeKeys({ [KEY]: key }),
      meter: fakeMeter(),
      upstream: up,
      requests: memoryLog(),
      log: { warn: () => undefined, info: (f) => infos.push(f) },
      newId: () => 'res-1',
      now: () => clock.t,
      // Just below 1, so a wait is its full cap.
      random: () => random * 0.999_999,
      sleep: (ms) => {
        waits.push(ms);
        clock.t += ms;
        return Promise.resolve();
      },
    });
    return { gateway, up, waits, infos };
  }

  it.each([
    ['rate_limited', 429],
    ['unavailable', 503],
    ['timeout', 408],
    ['timeout', 0],
  ] as const)(
    'REQ-522: retries %s (status %i) on the same target with full-jitter waits, then answers',
    async (failure, status) => {
      const { gateway, up, waits } = retrySetup([
        failed(failure, status),
        failed(failure, status),
        ok(),
      ]);
      const reply = await gateway.chat(request());
      expect(reply.status).toBe(200);
      expect(reply.headers['x-prism-fallback']).toBe('false');
      expect(up.calls.map((c) => c.target.provider)).toEqual(['alpha', 'alpha', 'alpha']);
      expect(waits).toEqual([99, 199]);
    },
  );

  it('REQ-522: after 1 + max_retries failures on a target it fails over, and retries the next too', async () => {
    const { gateway, up, waits } = retrySetup([
      failed('unavailable'),
      failed('unavailable'),
      failed('unavailable'),
      failed('rate_limited', 429),
      ok(),
    ]);
    const reply = await gateway.chat(request());
    expect(reply.status).toBe(200);
    expect(reply.headers['x-prism-fallback']).toBe('true');
    expect(up.calls.map((c) => c.target.provider)).toEqual([
      'alpha',
      'alpha',
      'alpha',
      'beta',
      'beta',
    ]);
    // No wait before a failover; each target's backoff starts again at the base.
    expect(waits).toEqual([99, 199, 99]);
  });

  it('REQ-522: waits are capped and drawn uniformly from zero', async () => {
    const key = { ...SHOWCASE, policy: { ...SHOWCASE.policy, maxRetries: 4 } };
    const results = [...Array<ReturnType<typeof failed>>(4).fill(failed('unavailable')), ok()];
    const high = retrySetup(results, key);
    expect((await high.gateway.chat(request())).status).toBe(200);
    expect(high.waits).toEqual([99, 199, 299, 299]);
    const zero = retrySetup(results, key, 0);
    await zero.gateway.chat(request());
    expect(zero.waits).toEqual([0, 0, 0, 0]);
  });

  it('REQ-522: a rejected request is not retried', async () => {
    const { gateway, up, waits } = retrySetup([failed('rejected', 400)]);
    expect((await gateway.chat(request())).status).toBe(422);
    expect(up.calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('REQ-522: a wait that would leave no room for an attempt is skipped for the next target', async () => {
    const { gateway, up, waits } = retrySetup([failed('unavailable'), ok()]);
    const reply = await gateway.chat(request({ deadlineMs: 150 }));
    expect(reply.status).toBe(200);
    expect(up.calls.map((c) => c.target.provider)).toEqual(['alpha', 'beta']);
    expect(waits).toEqual([]);
  });

  it('REQ-522, REQ-128: a relay key stays one pass even if its row says otherwise', async () => {
    const relayish = { ...VKEY, policy: { ...VKEY.policy, maxRetries: 3 } };
    const { gateway, up, waits } = retrySetup([failed('unavailable'), ok()], relayish);
    expect((await gateway.chat(request())).status).toBe(200);
    expect(up.calls.map((c) => c.target.provider)).toEqual(['alpha', 'beta']);
    expect(waits).toEqual([]);
  });

  it('REQ-522: logs every attempt with its outcome', async () => {
    const { gateway, infos } = retrySetup([failed('rate_limited', 429), ok()]);
    await gateway.chat(request());
    expect(infos).toEqual([
      expect.objectContaining({
        request_id: 'res-1',
        attempt: 1,
        target_attempt: 1,
        provider: 'alpha',
        model: 'alpha-small',
        outcome: 'rate_limited',
        upstream_status: 429,
        latency_ms: 10,
        backoff_ms: 0,
      }),
      expect.objectContaining({
        attempt: 2,
        target_attempt: 2,
        provider: 'alpha',
        outcome: 'ok',
        upstream_status: 200,
        backoff_ms: 99,
      }),
    ]);
    // Never the prompt or the provider's message: only ids, numbers and the outcome class.
    expect(JSON.stringify(infos)).not.toMatch(/hello there|mock rate_limited/);
  });

  it('REQ-522: the hold lives long enough for every retry and wait', async () => {
    const meter = fakeMeter();
    const gateway = createGatewayService(RETRY, {
      keys: fakeKeys({ [KEY]: SHOWCASE }),
      meter,
      upstream: scriptedUpstream([ok()]),
      requests: memoryLog(),
      log: { warn: () => undefined, info: () => undefined },
      newId: () => 'r',
      now: () => 0,
    });
    await gateway.chat(request());
    // fast has two targets: 2 * (3 attempts * 1000 ms + 2 waits * 300 ms), plus the grace.
    expect(meter.admits[0]?.holdForMs).toBe(2 * (3 * 1_000 + 2 * 300) + 30_000);
  });
});
