import { describe, expect, it } from 'vitest';
import { costMicros } from '../../src/domain/prices.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import {
  createGatewayService,
  REPLAY_TTL_MS,
  type ChatRequest,
  type GatewayConfig,
  type GatewayDeps,
} from '../../src/services/gateway-service.js';
import type { Upstream } from '../../src/services/ports.js';
import {
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedUpstream,
  VKEY,
  type FakeCache,
} from '../support/fakes.js';

const CONFIG: GatewayConfig = {
  attemptTimeoutMs: 1_000,
  minAttemptMs: 100,
  defaultMaxTokens: 256,
  holdGraceMs: 30_000,
  answerReplay: true,
};
// Built, not written out, so the secret scan doesn't read a test key as a real one.
const KEY2 = 'pk_test_' + 'e'.repeat(32);
const WORKSPACE = '5b0f3c1e-7a51-4c55-9a43-2c1d8f0e6a10';

function request(over: Partial<ChatRequest> | { readonly callPhase: undefined } = {}): ChatRequest {
  const { callPhase, ...rest } = { callPhase: 'first' as const, ...over };
  return {
    ...(callPhase === undefined ? {} : { callPhase }),
    apiKey: KEY,
    model: 'fast',
    messages: [{ content: 'classify this ticket' }],
    maxTokens: 100,
    body: { messages: [{ role: 'user', content: 'classify this ticket' }], temperature: 0 },
    deadlineMs: undefined,
    idempotencyKey: 'run-1:3',
    traceId: 'trace-abc',
    otelTraceId: undefined,
    ...rest,
  };
}

function setup(
  up: Upstream,
  opts: {
    cache?: FakeCache;
    config?: GatewayConfig;
    keys?: GatewayDeps['keys'];
    connections?: GatewayDeps['connections'];
  } = {},
) {
  const cache = opts.cache ?? fakeCache();
  const meter = fakeMeter();
  const log = memoryLog();
  const warnings: string[] = [];
  const infos: string[] = [];
  const gateway = createGatewayService(opts.config ?? CONFIG, {
    keys: opts.keys ?? fakeKeys(),
    meter,
    upstream: up,
    requests: log,
    cache,
    ...(opts.connections === undefined ? {} : { connections: opts.connections }),
    log: { warn: (_f, msg) => warnings.push(msg), info: (_f, msg) => infos.push(msg) },
    newId: () => 'res-1',
    now: () => 0,
  });
  return { gateway, cache, meter, log, warnings, infos };
}

describe('gateway: answer replay (REQ-570)', () => {
  it('REQ-570: a finished answer is stored for 24 h and handed back to the same step and phase with no provider call, hold or charge', async () => {
    const up = scriptedUpstream([ok('{"label":"billing"}', 10, 5)]);
    const { gateway, cache, meter, log, infos } = setup(up);
    const first = await gateway.chat(request());
    expect(first.status).toBe(200);
    expect(first.headers['x-prism-replay']).toBeUndefined();
    expect(cache.puts.map((p) => p.ttlMs)).toEqual([REPLAY_TTL_MS]);
    expect(REPLAY_TTL_MS).toBe(24 * 60 * 60 * 1_000);

    // The worker died before its checkpoint; the retry sends the same step key and request.
    const again = await gateway.chat(request({ traceId: 'trace-abc' }));
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(again.headers).toEqual({
      'x-prism-provider': 'alpha',
      'x-prism-fallback': 'false',
      'x-prism-cost-usd': '0.000000',
      'x-prism-cache': 'miss',
      'x-prism-replay': 'true',
    });
    expect(up.calls).toHaveLength(1);
    expect(meter.admits).toHaveLength(1);
    expect(infos).toContain('answer replayed');
    expect(
      log.rows.map((r) => [
        r.status,
        r.costMicros,
        r.attempts,
        r.cacheHit,
        r.cache,
        r.provider,
        r.replayed,
      ]),
    ).toEqual([
      [200, costMicros('alpha-small', 10, 5), 1, false, 'bypass', 'alpha', false],
      [200, 0n, 0, false, 'bypass', 'alpha', true],
    ]);
    expect(log.rows[1]).toMatchObject({
      model: 'alpha-small',
      promptTokens: 10,
      completionTokens: 5,
      idempotencyKey: 'run-1:3',
      chargeStatus: 'none',
    });
  });

  it('REQ-570: the repair call never gets the first answer back, and a crash during the repair replays only the first call', async () => {
    const up = scriptedUpstream([ok('not json'), ok('{"label":"billing"}'), ok('unused')]);
    const { gateway } = setup(up);
    const firstBody = request().body;
    const repairBody = {
      ...firstBody,
      messages: [
        { role: 'user', content: 'classify this ticket' },
        { role: 'assistant', content: 'not json' },
        { role: 'user', content: 'fix it' },
      ],
    };
    await gateway.chat(request());
    // Same body under the repair phase still misses: the phase is part of the key.
    const samePhaseless = await gateway.chat(request({ callPhase: 'repair' }));
    expect(samePhaseless.headers['x-prism-replay']).toBeUndefined();
    expect(up.calls).toHaveLength(2);

    // The worker died mid-repair: the retry's first call replays, its repair is paid for again.
    const retryFirst = await gateway.chat(request());
    expect(retryFirst.headers['x-prism-replay']).toBe('true');
    const retryRepair = await gateway.chat(request({ callPhase: 'repair', body: repairBody }));
    expect(retryRepair.headers['x-prism-replay']).toBeUndefined();
    expect(up.calls).toHaveLength(3);
  });

  it('REQ-570: another step, another request, max_tokens or alias, or another key never gets the stored answer', async () => {
    const keys = fakeKeys({ [KEY]: VKEY, [KEY2]: { ...VKEY, id: 'k2' } });
    const up = scriptedUpstream(Array.from({ length: 7 }, () => ok()));
    const { gateway, cache } = setup(up, { keys });
    await gateway.chat(request());
    const misses = [
      request({ idempotencyKey: 'run-1:4' }),
      request({ idempotencyKey: 'run-2:3' }),
      request({
        body: { messages: [{ role: 'user', content: 'classify this ticket!' }], temperature: 0 },
      }),
      request({ maxTokens: 101 }),
      request({ model: 'smart' }),
      request({ apiKey: KEY2 }),
    ];
    for (const r of misses) {
      const reply = await gateway.chat(r);
      expect([r.idempotencyKey, reply.headers['x-prism-replay']]).toEqual([
        r.idempotencyKey,
        undefined,
      ]);
    }
    expect(up.calls).toHaveLength(7);
    // The fake looks up by hash alone: every one of those is its own entry.
    expect(new Set(cache.puts.map((p) => p.entryHash)).size).toBe(7);
    // The other key's lookup is scoped to its own id.
    expect(cache.gets.at(-1)?.keyId).toBe('k2');
  });

  it('REQ-570: the same body with its fields in another order replays, and temperature does not matter', async () => {
    const up = scriptedUpstream([ok('a sample')]);
    const { gateway } = setup(up);
    const warm = {
      messages: [{ role: 'user', content: 'classify this ticket' }],
      temperature: 0.7,
    };
    await gateway.chat(request({ body: warm }));
    const reordered = await gateway.chat(
      request({
        body: { temperature: 0.7, messages: [{ content: 'classify this ticket', role: 'user' }] },
      }),
    );
    expect(reordered.headers['x-prism-replay']).toBe('true');
    expect(up.calls).toHaveLength(1);
  });

  it('REQ-570: off by default, and never without a step key or a known phase', async () => {
    const offConfig: GatewayConfig = { ...CONFIG, answerReplay: false };
    const defaultConfig: GatewayConfig = {
      attemptTimeoutMs: CONFIG.attemptTimeoutMs,
      minAttemptMs: CONFIG.minAttemptMs,
      defaultMaxTokens: CONFIG.defaultMaxTokens,
      holdGraceMs: CONFIG.holdGraceMs,
    };
    const cases: [string, Parameters<typeof request>[0], GatewayConfig][] = [
      ['flag off', {}, offConfig],
      ['flag unset', {}, defaultConfig],
      ['no step key', { idempotencyKey: undefined }, CONFIG],
      ['no phase', { callPhase: undefined }, CONFIG],
    ];
    for (const [name, over, config] of cases) {
      const up = scriptedUpstream([ok(), ok()]);
      const { gateway, cache } = setup(up, { config });
      await gateway.chat(request(over));
      const again = await gateway.chat(request(over));
      expect([
        name,
        again.headers['x-prism-replay'],
        up.calls.length,
        cache.gets.length,
        cache.puts.length,
      ]).toEqual([name, undefined, 2, 0, 0]);
    }
  });

  it('REQ-570: a failed lookup is a paid miss and a failed store still returns the paid answer', async () => {
    const reads = setup(scriptedUpstream([ok('paid')]), { cache: fakeCache('get') });
    const read = await reads.gateway.chat(request());
    expect([read.status, read.headers['x-prism-replay']]).toEqual([200, undefined]);
    expect(reads.warnings).toEqual(['replay read failed']);

    const writes = setup(scriptedUpstream([ok('paid')]), { cache: fakeCache('put') });
    const written = await writes.gateway.chat(request());
    expect(written.status).toBe(200);
    expect(writes.warnings).toEqual(['replay write failed']);
  });

  it('REQ-570: a workspace connection key replays too, scoped to its key and workspace', async () => {
    const model = 'conn_1/vendor-chat';
    const up = scriptedUpstream([ok('from the vendor', 20, 4)]);
    const connections: GatewayDeps['connections'] = {
      resolve: (workspaceId, selector) =>
        Promise.resolve(
          workspaceId === WORKSPACE && selector === model
            ? {
                target: {
                  provider: 'conn_1',
                  model: 'vendor-chat',
                  price: { inputPerMillion: 100n, outputPerMillion: 200n },
                },
                dataControls: { region: null, zeroRetention: false, dataCollection: null },
                structuredOutput: true,
                call: (c) => up.call(c),
              }
            : undefined,
        ),
    };
    const keys = fakeKeys({
      [KEY]: { ...VKEY, workspaceId: WORKSPACE, allowedModels: [model] },
    });
    const { gateway, log } = setup(scriptedUpstream([]), { keys, connections });
    await gateway.chat(request({ model }));
    const again = await gateway.chat(request({ model }));
    expect(again.headers['x-prism-replay']).toBe('true');
    expect(again.headers['x-prism-provider']).toBe('conn_1');
    expect(up.calls).toHaveLength(1);
    expect(log.rows.map((r) => [r.workspaceId, r.costMicros])).toEqual([
      [WORKSPACE, log.rows[0]?.costMicros],
      [WORKSPACE, 0n],
    ]);
    expect(log.rows[0]?.costMicros).toBeGreaterThan(0n);
  });
});

describe('chat controller: call phase (REQ-570)', () => {
  function seen(phase: string | undefined): Promise<ChatRequest['callPhase'] | 'absent'> {
    let got: ChatRequest['callPhase'] | 'absent' = 'absent';
    const controller = createChatController({
      chat: (req) => {
        got = req.callPhase === undefined ? 'absent' : req.callPhase;
        return Promise.resolve({ status: 200, headers: {}, body: {} });
      },
    });
    return controller
      .completions({
        body: { model: 'fast', messages: [{ role: 'user', content: 'hi' }] },
        header: (name) =>
          name === 'authorization'
            ? `Bearer ${KEY}`
            : name === 'x-relay-call-phase'
              ? phase
              : undefined,
      })
      .then(() => got);
  }

  it('REQ-570: reads x-relay-call-phase as first or repair, case and spaces aside, and anything else as none', async () => {
    expect(await seen('first')).toBe('first');
    expect(await seen(' Repair ')).toBe('repair');
    expect(await seen('second')).toBe('absent');
    expect(await seen('')).toBe('absent');
    expect(await seen(undefined)).toBe('absent');
  });
});
