import { describe, expect, it } from 'vitest';
import { chainFor } from '../../src/domain/aliases.js';
import { costMicros, formatUsd, holdMicros } from '../../src/domain/prices.js';
import {
  createGatewayService,
  type ChatReply,
  type ChatRequest,
  type GatewayConfig,
} from '../../src/services/gateway-service.js';
import type { VirtualKey } from '../../src/domain/keys.js';
import type { StreamEvent, StreamingUpstream } from '../../src/domain/ports.js';
import {
  delta,
  failed,
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  scriptedStreamer,
  scriptedUpstream,
  usageChunk,
  VKEY,
  type FakeMeter,
  type StreamScript,
} from '../support/fakes.js';

const CONFIG: GatewayConfig = {
  attemptTimeoutMs: 1_000,
  minAttemptMs: 100,
  defaultMaxTokens: 256,
  holdGraceMs: 30_000,
  cacheTtlMs: 60_000,
  streamIdleMs: 2_000,
  streamMaxMs: 60_000,
};

const STREAM_KEY = 'pk_stream_0123456789abcdef0123456789abcd';
const SVKEY: VirtualKey = {
  ...VKEY,
  id: 'k-stream',
  policy: { origin: 'showcase', maxRetries: 0, semanticCache: false, stream: true },
};

function request(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    apiKey: STREAM_KEY,
    model: 'fast',
    messages: [{ content: 'hello there' }],
    maxTokens: 100,
    body: { messages: [{ role: 'user', content: 'hello there' }], temperature: 0 },
    deadlineMs: undefined,
    idempotencyKey: undefined,
    traceId: undefined,
    otelTraceId: undefined,
    stream: true,
    signal: new AbortController().signal,
    cacheAllowed: true,
    ...over,
  };
}

function setup(
  scripts: readonly StreamScript[],
  meter: FakeMeter = fakeMeter(),
  config: GatewayConfig = CONFIG,
  custom?: StreamingUpstream,
) {
  const streamer = scriptedStreamer(scripts);
  const upstream = scriptedUpstream([]);
  const log = memoryLog();
  const cache = fakeCache();
  const warnings: string[] = [];
  const gateway = createGatewayService(config, {
    keys: fakeKeys({ [KEY]: VKEY, [STREAM_KEY]: SVKEY }),
    meter,
    upstream,
    streamer: custom ?? streamer,
    requests: log,
    cache,
    log: { warn: (_f, msg) => warnings.push(msg), info: () => undefined },
    newId: () => 'res-1',
    now: () => 0,
  });
  return { gateway, streamer, upstream, log, cache, meter, warnings };
}

/**
 * Pipes a stream reply into memory. `abortAfter` aborts once that many writes are in; past
 * `stallAfter` writes, a write never completes, as for a client that stopped reading.
 */
async function pipe(
  reply: ChatReply,
  opts: { ctl?: AbortController; abortAfter?: number; stallAfter?: number } = {},
) {
  const writes: string[] = [];
  let closed = 0;
  if (reply.stream === undefined) throw new Error(`not a stream: ${String(reply.status)}`);
  await reply.stream.pipe({
    write: (chunk) => {
      if (writes.length >= (opts.stallAfter ?? Infinity)) return new Promise(() => undefined);
      writes.push(chunk);
      if (writes.length >= (opts.abortAfter ?? Infinity)) opts.ctl?.abort();
      return Promise.resolve();
    },
    close: () => {
      closed += 1;
    },
  });
  return Object.assign(writes, { closed });
}

/** A streamer that opens on `first` and then runs `later` for the rest. */
function oneStream(
  first: StreamEvent,
  later: () => AsyncGenerator<StreamEvent>,
): StreamingUpstream {
  return {
    stream: () => Promise.resolve({ kind: 'open', first, rest: later(), cancel: () => undefined }),
  };
}

const HOLD = holdMicros(chainFor('fast') ?? [], 4, 100);

describe('gateway: streaming (REQ-523)', () => {
  it('REQ-523: a key without stream gets a 400 with no hold, upstream call or log row', async () => {
    const { gateway, streamer, meter, log } = setup([]);
    const reply = await gateway.chat(request({ apiKey: KEY }));
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ error: { code: 'invalid_request' } });
    expect(reply.stream).toBeUndefined();
    expect([meter.admits.length, streamer.calls.length, log.rows.length]).toEqual([0, 0, 0]);
  });

  it('REQ-523: an unknown key asking to stream is still a 401', async () => {
    const { gateway } = setup([]);
    const reply = await gateway.chat(request({ apiKey: 'pk_nobody_0123456789abcdef0123456789ab' }));
    expect(reply.status).toBe(401);
  });

  it('REQ-523: pipes each event in order, then the usage event, then [DONE], and settles once', async () => {
    const { gateway, meter, log, streamer } = setup([
      { events: [delta('Hel'), delta('lo'), usageChunk(4, 2)] },
    ]);
    const reply = await gateway.chat(request());
    expect(reply.status).toBe(200);
    expect(reply.headers).toEqual({
      'x-prism-provider': 'alpha',
      'x-prism-fallback': 'false',
      'x-prism-cache': 'miss',
      'x-prism-cost-usd': formatUsd(HOLD),
    });
    // Nothing is settled or logged until the stream is over.
    expect([meter.settles.length, log.rows.length]).toEqual([0, 0]);
    const writes = await pipe(reply);
    const cost = costMicros('alpha-small', 4, 2);
    expect([...writes]).toEqual([
      `data: ${JSON.stringify(delta('Hel'))}\n\n`,
      `data: ${JSON.stringify(delta('lo'))}\n\n`,
      `data: ${JSON.stringify(usageChunk(4, 2))}\n\n`,
      `event: prism.usage\ndata: ${JSON.stringify({ prompt_tokens: 4, completion_tokens: 2, cost_usd: formatUsd(cost), estimated: false })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: cost }]);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({
      status: 200,
      errorCode: null,
      provider: 'alpha',
      promptTokens: 4,
      completionTokens: 2,
      costMicros: cost,
    });
    expect(streamer.cancels).toBe(1);
  });

  it('REQ-529: a stream that failed over logs both attempts, a bypassed cache and its settled charge', async () => {
    const { gateway, log } = setup([
      failed('unavailable'),
      { events: [delta('b'), usageChunk(4, 2)] },
    ]);
    await pipe(await gateway.chat(request()));
    expect(log.rows[0]).toMatchObject({
      cache: 'bypass',
      attempts: 2,
      chargeStatus: 'settled',
      chargedMicros: costMicros('beta-small', 4, 2),
    });
  });

  it('REQ-523: sends the stream limits upstream and holds the budget for the whole stream', async () => {
    const { gateway, streamer, meter } = setup([{ events: [delta('a'), usageChunk(1, 1)] }]);
    await pipe(await gateway.chat(request()));
    expect(streamer.calls[0]).toMatchObject({ timeoutMs: 1_000, idleMs: 2_000, maxMs: 60_000 });
    expect(streamer.calls[0]?.body).toMatchObject({ max_tokens: 100 });
    expect(meter.admits[0]?.holdForMs).toBe(2_000 + 60_000 + 30_000);
  });

  it('REQ-523: fails over before the first byte, and says so in the headers', async () => {
    const { gateway, streamer } = setup([
      failed('unavailable'),
      { events: [delta('b'), usageChunk(1, 1)] },
    ]);
    const reply = await gateway.chat(request());
    expect(reply.headers['x-prism-provider']).toBe('beta');
    expect(reply.headers['x-prism-fallback']).toBe('true');
    expect(streamer.calls.map((c) => c.target.provider)).toEqual(['alpha', 'beta']);
    await pipe(reply);
  });

  it('REQ-522: a showcase key retries a target before the first byte, and never after it', async () => {
    const streamer = scriptedStreamer([
      failed('rate_limited'),
      { events: [delta('a')], breakWith: 'unavailable' },
    ]);
    const sleeps: number[] = [];
    const gateway = createGatewayService(CONFIG, {
      keys: fakeKeys({ [STREAM_KEY]: { ...SVKEY, policy: { ...SVKEY.policy, maxRetries: 2 } } }),
      meter: fakeMeter(),
      upstream: scriptedUpstream([]),
      streamer,
      requests: memoryLog(),
      log: { warn: () => undefined, info: () => undefined },
      newId: () => 'res-1',
      now: () => 0,
      random: () => 0.5,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    const reply = await gateway.chat(request());
    expect(reply.headers['x-prism-provider']).toBe('alpha');
    expect(reply.headers['x-prism-fallback']).toBe('false');
    const writes = await pipe(reply);
    expect(writes.at(-1)).toContain('event: error');
    // One retry on alpha before it opened; the break mid-stream started nothing new.
    expect(streamer.calls.map((c) => c.target.provider)).toEqual(['alpha', 'alpha']);
    expect(sleeps).toEqual([100]);
  });

  it('REQ-527: a showcase key may stream model auto, and the reply names the route', async () => {
    const streamer = scriptedStreamer([{ events: [delta('a'), usageChunk(1, 1)] }]);
    const gateway = createGatewayService(CONFIG, {
      keys: fakeKeys({ [STREAM_KEY]: SVKEY }),
      meter: fakeMeter(),
      upstream: scriptedUpstream([]),
      streamer,
      requests: memoryLog(),
      log: { warn: () => undefined, info: () => undefined },
      newId: () => 'res-1',
      now: () => 0,
    });
    const reply = await gateway.chat(request({ model: 'auto' }));
    expect(reply.stream).toBeDefined();
    expect(reply.headers['x-prism-route-reason']).toEqual(expect.any(String));
    expect(streamer.calls).toHaveLength(1);
    await pipe(reply);
  });

  it('REQ-523: when no target opens, the reply is a plain error and the hold is released', async () => {
    const { gateway, meter, log } = setup([failed('unavailable'), failed('timeout')]);
    const reply = await gateway.chat(request());
    expect(reply.stream).toBeUndefined();
    expect([reply.status, reply.body]).toMatchObject([
      504,
      { error: { code: 'upstream_timeout' } },
    ]);
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: 0n }]);
    expect(log.rows).toHaveLength(1);
  });

  it('REQ-523: a break after the first byte ends with an error event and no [DONE]', async () => {
    const { gateway, meter, log } = setup([
      { events: [delta('partial answer')], breakWith: 'unavailable' },
    ]);
    const writes = await pipe(await gateway.chat(request()));
    expect(writes.at(-1)).toBe(
      `event: error\ndata: ${JSON.stringify({ error: { code: 'upstream_unavailable', message: 'alpha: mock unavailable' } })}\n\n`,
    );
    expect(writes.some((w) => w.includes('[DONE]') || w.includes('prism.usage'))).toBe(false);
    expect(meter.settles).toHaveLength(1);
    const charged = meter.settles[0]?.actualMicros ?? 0n;
    expect(charged > 0n && charged <= HOLD).toBe(true);
    expect(log.rows[0]).toMatchObject({ status: 200, errorCode: 'upstream_unavailable' });
  });

  it('REQ-523: a client that disconnects mid-stream cancels upstream and settles exactly once', async () => {
    // The provider goes quiet after one event: only the cancel on abort can end this stream.
    const { gateway, meter, log, streamer } = setup([{ events: [delta('one')], hang: true }]);
    const ctl = new AbortController();
    const reply = await gateway.chat(request({ signal: ctl.signal }));
    const writes = await pipe(reply, { ctl, abortAfter: 1 });
    expect(writes).toHaveLength(1);
    expect(streamer.cancels).toBe(1);
    expect(meter.settles).toHaveLength(1);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ errorCode: 'client_closed', completionTokens: null });
  });

  it('REQ-523: a client that stops reading is dropped after the idle limit and still charged once', async () => {
    const { gateway, meter, log } = setup(
      [{ events: [delta('one'), delta('two'), delta('three')], hang: true }],
      fakeMeter(),
      { ...CONFIG, streamIdleMs: 50 },
    );
    const writes = await pipe(await gateway.chat(request()), { stallAfter: 1 });
    expect([writes.length, writes.closed]).toEqual([1, 1]);
    expect(meter.settles).toHaveLength(1);
    expect((meter.settles[0]?.actualMicros ?? 0n) > 0n).toBe(true);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ errorCode: 'client_stalled' });
  });

  it('REQ-523: a client gone before the first byte is logged as client_closed, not as the provider', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const { gateway, meter, log, streamer } = setup([]);
    const reply = await gateway.chat(request({ signal: ctl.signal }));
    expect(reply.stream).toBeUndefined();
    expect(streamer.calls).toHaveLength(0);
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: 0n }]);
    expect(log.rows[0]).toMatchObject({ errorCode: 'client_closed' });
  });

  it('REQ-523: a provider break while the client has stopped reading still closes the socket', async () => {
    const { gateway, meter, log } = setup(
      [{ events: [delta('one')], breakWith: 'unavailable' }],
      fakeMeter(),
      { ...CONFIG, streamIdleMs: 50 },
    );
    const writes = await pipe(await gateway.chat(request()), { stallAfter: 1 });
    expect(writes.closed).toBe(1);
    expect(meter.settles).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ errorCode: 'upstream_unavailable' });
  });

  it('REQ-523: a sink whose close throws still settles and logs the call', async () => {
    const { gateway, meter, log } = setup(
      [{ events: [delta('one'), delta('two')], hang: true }],
      fakeMeter(),
      { ...CONFIG, streamIdleMs: 50 },
    );
    const reply = await gateway.chat(request());
    if (reply.stream === undefined) throw new Error('not a stream');
    let writes = 0;
    await reply.stream.pipe({
      write: () => (writes++ > 0 ? new Promise(() => undefined) : Promise.resolve()),
      close: () => {
        throw new Error('socket already gone');
      },
    });
    expect(meter.settles).toHaveLength(1);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ errorCode: 'client_stalled' });
  });

  it('REQ-523: a stalled socket still closes when the settle throws', async () => {
    const { gateway, meter, log } = setup(
      [{ events: [delta('one'), delta('two')], hang: true }],
      fakeMeter('admitted', 'throw'),
      { ...CONFIG, streamIdleMs: 50 },
    );
    const writes = await pipe(await gateway.chat(request()), { stallAfter: 1 });
    expect(writes.closed).toBe(1);
    expect(meter.settles.length).toBeGreaterThan(0);
    expect(log.rows.length).toBeLessThanOrEqual(1);
  });

  it('REQ-523: an aborted stream keeps a rate_limited refusal as rate_limited', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const { gateway, log } = setup([], fakeMeter('rate_limited'));
    const reply = await gateway.chat(request({ signal: ctl.signal }));
    expect(reply.status).toBe(429);
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ errorCode: 'rate_limited' });
  });

  it('REQ-523: a client that left does not turn a pre-stream refusal into client_closed', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const { gateway, log } = setup([]);
    const reply = await gateway.chat(request({ apiKey: 'sk-unknown', signal: ctl.signal }));
    expect(reply.status).toBe(401);
    expect(log.rows.every((r) => r.errorCode !== 'client_closed')).toBe(true);
  });

  it('REQ-523: a gateway bug mid-stream sends an error event, settles and logs once, then surfaces', async () => {
    const bug = new TypeError('boom');
    const { gateway, meter, log } = setup(
      [],
      fakeMeter(),
      CONFIG,
      oneStream({ raw: '{}', data: {} }, async function* () {
        await Promise.resolve();
        yield* [];
        throw bug;
      }),
    );
    const reply = await gateway.chat(request());
    const writes: string[] = [];
    await expect(
      reply.stream?.pipe({
        write: (c) => {
          writes.push(c);
          return Promise.resolve();
        },
        close: () => undefined,
      }),
    ).rejects.toBe(bug);
    expect(writes.at(-1)).toContain('event: error');
    expect(meter.settles).toHaveLength(1);
    expect(log.rows[0]).toMatchObject({ errorCode: 'internal' });
  });

  it('REQ-523: a multi-line provider event keeps a data: prefix on every line', async () => {
    const { gateway } = setup(
      [],
      fakeMeter(),
      CONFIG,
      oneStream({ raw: '{"a":\n1}', data: { a: 1 } }, async function* () {
        yield* [];
        await Promise.resolve();
      }),
    );
    const writes = await pipe(await gateway.chat(request()));
    expect(writes[0]).toBe('data: {"a":\ndata: 1}\n\n');
  });

  it('REQ-523: without usage the cost is estimated from what streamed, capped at the hold', async () => {
    const { gateway, meter } = setup([{ events: [delta('x'.repeat(30))] }]);
    const writes = await pipe(await gateway.chat(request()));
    const usage = writes.find((w) => w.startsWith('event: prism.usage'));
    expect(usage).toContain('"estimated":true');
    const est = costMicros('alpha-small', 4, 10);
    expect(meter.settles).toEqual([{ reservationId: 'res-1', actualMicros: est }]);
    expect(est <= HOLD).toBe(true);
  });

  it('REQ-523: a stream never reads or writes the exact-match cache', async () => {
    const { gateway, cache } = setup([{ events: [delta('a'), usageChunk(1, 1)] }]);
    await pipe(await gateway.chat(request()));
    expect([cache.gets.length, cache.puts.length]).toEqual([0, 0]);
  });

  it('REQ-570: a stream never takes part in answer replay, even with a step key and a phase', async () => {
    const { gateway, cache } = setup(
      [{ events: [delta('a'), usageChunk(1, 1)] }, { events: [delta('a'), usageChunk(1, 1)] }],
      fakeMeter(),
      { ...CONFIG, answerReplay: true },
    );
    const asked = request({ idempotencyKey: 'run-1:3', callPhase: 'first', cacheAllowed: false });
    await pipe(await gateway.chat(asked));
    const again = await gateway.chat(asked);
    expect(again.headers['x-prism-replay']).toBeUndefined();
    await pipe(again);
    expect([cache.gets.length, cache.puts.length]).toEqual([0, 0]);
  });
});
