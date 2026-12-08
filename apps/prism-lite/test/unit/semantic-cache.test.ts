import { describe, expect, it } from 'vitest';
import type {
  SemanticEntry,
  SemanticScope,
  SemanticStore,
} from '../../src/domain/cache/semantic.js';
import type { Embedder } from '../../src/domain/embedding/embedder.js';
import { createFakeEmbedder } from '../../src/domain/embedding/fake-embedder.js';
import type { VirtualKey } from '../../src/domain/keys.js';
import { RELAY_KEY_POLICY } from '../../src/domain/keys.js';
import {
  createGatewayService,
  type ChatReply,
  type ChatRequest,
  type GatewayConfig,
} from '../../src/services/gateway-service.js';
import type { Upstream } from '../../src/services/ports.js';
import {
  createSemanticCache,
  normalizePrompt,
  type SemanticCache,
} from '../../src/services/semantic-cache.js';
import {
  failed,
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  delta,
  scriptedStreamer,
  scriptedUpstream,
  usageChunk,
  VKEY,
  type StreamScript,
} from '../support/fakes.js';

const TTL = 60_000;
const CONFIG: GatewayConfig = {
  attemptTimeoutMs: 1_000,
  minAttemptMs: 100,
  defaultMaxTokens: 256,
  holdGraceMs: 30_000,
  cacheTtlMs: TTL,
};
const SHOWCASE: VirtualKey = {
  ...VKEY,
  policy: { origin: 'showcase', maxRetries: 0, semanticCache: true, stream: true },
};
// Built, not written out, so the secret scan doesn't read a test key as a real one.
const KEY2 = 'pk_test_' + 'e'.repeat(32);

function ask(content: string, over: Partial<ChatRequest> = {}): ChatRequest {
  const messages = [
    { role: 'system', content: 'You answer order questions.' },
    { role: 'user', content },
  ];
  return {
    apiKey: KEY,
    model: 'fast',
    messages,
    maxTokens: 100,
    body: { messages, temperature: 0 },
    deadlineMs: undefined,
    idempotencyKey: undefined,
    traceId: undefined,
    otelTraceId: undefined,
    ...over,
  };
}

function streamed(content: string, signal = new AbortController().signal): ChatRequest {
  const base = ask(content);
  // The controller strips stream from the body; it is kept here to show the scope ignores it.
  return { ...base, stream: true, signal, body: { ...base.body, stream: true } };
}

const finish = (reason: string): Record<string, unknown> => ({
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
});

/** Lets a store that the stream doesn't wait for finish. */
const drained = () => new Promise<void>((r) => setImmediate(r));

/** The data line of one SSE write. */
function dataOf(write: string | undefined): string {
  const line = (write ?? '').split('\n').find((l) => l.startsWith('data: '));
  return (line ?? '').slice('data: '.length);
}

/** Pipes a stream reply into memory; see gateway-stream.test.ts. */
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

interface Stored {
  readonly scope: SemanticScope;
  readonly entry: SemanticEntry;
  readonly ttlMs: number;
  readonly id: number;
}

/** In memory, filtered exactly as the repository's statements are, newest first. */
function memoryStore(fail?: 'read' | 'write') {
  const rows: Stored[] = [];
  let clock = 0;
  let vectorReads = 0;
  const same = (a: SemanticScope, b: SemanticScope) =>
    a.keyId === b.keyId && a.scopeHash === b.scopeHash && a.embedModel === b.embedModel;
  const live = (scope: SemanticScope) =>
    rows.filter((r) => same(r.scope, scope)).sort((a, b) => b.id - a.id);
  const store: SemanticStore = {
    exact(scope, promptHash) {
      if (fail === 'read') return Promise.reject(new Error('relation does not exist'));
      return Promise.resolve(live(scope).find((r) => r.entry.promptHash === promptHash)?.entry);
    },
    vectors(scope, limit) {
      if (fail === 'read') return Promise.reject(new Error('relation does not exist'));
      vectorReads += 1;
      return Promise.resolve(
        live(scope)
          .slice(0, limit)
          .map((r) => ({ id: String(r.id), embedding: r.entry.embedding })),
      );
    },
    entry(scope, id) {
      return Promise.resolve(live(scope).find((r) => String(r.id) === id)?.entry);
    },
    put(scope, entry, ttlMs) {
      if (fail === 'write') return Promise.reject(new Error('disk full'));
      const i = rows.findIndex(
        (r) => same(r.scope, scope) && r.entry.promptHash === entry.promptHash,
      );
      if (i >= 0) rows.splice(i, 1);
      clock += 1;
      rows.push({ scope, entry, ttlMs, id: clock });
      return Promise.resolve();
    },
  };
  return { store, rows, vectorReads: () => vectorReads };
}

function counting(inner: Embedder, fail = false) {
  const texts: string[] = [];
  const embedder: Embedder = {
    model: inner.model,
    dimensions: inner.dimensions,
    embed(text) {
      texts.push(text);
      return fail ? Promise.reject(new Error('session released')) : inner.embed(text);
    },
    close: () => inner.close(),
  };
  return { embedder, texts };
}

function setup(
  up: Upstream,
  opts: {
    threshold?: number;
    fail?: 'read' | 'write' | 'embed';
    keys?: Record<string, VirtualKey>;
    ttl?: number;
    meter?: ReturnType<typeof fakeMeter>;
    cache?: ReturnType<typeof fakeCache>;
    streams?: readonly StreamScript[];
    streamIdleMs?: number;
  } = {},
) {
  const { store, rows, vectorReads } = memoryStore(
    opts.fail === 'read' || opts.fail === 'write' ? opts.fail : undefined,
  );
  const { embedder, texts } = counting(createFakeEmbedder(256), opts.fail === 'embed');
  const warnings: string[] = [];
  const infos: { fields: Readonly<Record<string, unknown>>; msg: string }[] = [];
  const log = {
    warn: (_f: Readonly<Record<string, unknown>>, msg: string) => warnings.push(msg),
    info: (fields: Readonly<Record<string, unknown>>, msg: string) => infos.push({ fields, msg }),
  };
  const semantic: SemanticCache = createSemanticCache(
    { threshold: opts.threshold ?? 0.8, candidates: 50 },
    { store, embedder, log, now: () => 0 },
  );
  const requests = memoryLog();
  const meter = opts.meter ?? fakeMeter();
  const streamer = scriptedStreamer(opts.streams ?? []);
  const gateway = createGatewayService(
    {
      ...CONFIG,
      cacheTtlMs: opts.ttl ?? TTL,
      ...(opts.streamIdleMs === undefined ? {} : { streamIdleMs: opts.streamIdleMs }),
    },
    {
      streamer,
      keys: fakeKeys(opts.keys ?? { [KEY]: SHOWCASE }),
      meter,
      upstream: up,
      requests,
      semantic,
      ...(opts.cache === undefined ? {} : { cache: opts.cache }),
      log,
      newId: () => 'res-1',
      now: () => 0,
    },
  );
  return { gateway, rows, texts, warnings, infos, requests, meter, vectorReads, streamer };
}

describe('REQ-524: semantic cache', () => {
  it('REQ-524: a paraphrase in the same scope is served from the cache without upstream, charged nothing', async () => {
    const up = scriptedUpstream([ok('it ships today', 12, 4)]);
    const { gateway, rows, requests, meter, infos } = setup(up);
    const first = await gateway.chat(ask('Where is my order right now?'));
    expect(first.headers['x-prism-cache']).toBe('miss');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ttlMs).toBe(TTL);
    // The vector and a hash of the prompt are stored, never the prompt.
    expect(JSON.stringify(rows[0]?.entry)).not.toContain('order');

    const second = await gateway.chat(ask('where is my order now?'));
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.headers).toEqual({
      'x-prism-provider': 'alpha',
      'x-prism-fallback': 'false',
      'x-prism-cost-usd': '0.000000',
      'x-prism-cache': 'hit',
    });
    expect(up.calls).toHaveLength(1);
    // The hit was admitted like any call, then its hold was released at no charge.
    expect(meter.admits).toHaveLength(2);
    expect(meter.settles.map((x) => x.actualMicros)).toEqual([expect.any(BigInt), 0n]);
    expect(requests.rows.map((r) => [r.cache, r.cacheHit, r.costMicros])).toEqual([
      ['miss', false, expect.any(BigInt)],
      ['hit', true, 0n],
    ]);
    expect(requests.rows[1]).toMatchObject({ promptTokens: 12, completionTokens: 4 });
    const hit = infos.find((i) => i.msg === 'semantic cache hit');
    expect(hit?.fields).toMatchObject({ request_id: 'res-1', compared: 1 });
    expect(hit?.fields['similarity']).toBeGreaterThanOrEqual(0.8);
  });

  it('REQ-524: the same prompt once normalised is a hit without embedding it', async () => {
    const up = scriptedUpstream([ok('it ships today')]);
    const { gateway, texts, vectorReads } = setup(up);
    await gateway.chat(ask('Where is my order?'));
    expect(texts).toEqual(['Where is my order?']);
    expect(vectorReads()).toBe(1);
    const again = await gateway.chat(ask('  WHERE   is my\norder?  '));
    expect(again.headers['x-prism-cache']).toBe('hit');
    // Answered by the exact read alone: no embedding and no read of the scope's vectors.
    expect(texts).toHaveLength(1);
    expect(vectorReads()).toBe(1);
    expect(normalizePrompt('  Ｗhere IS\tmy\n order? ')).toBe('where is my order?');
  });

  it('REQ-524: a prompt below the threshold is a miss, paid for and stored beside the first', async () => {
    const up = scriptedUpstream([ok('one'), ok('two')]);
    const { gateway, rows } = setup(up);
    await gateway.chat(ask('Where is my order?'));
    const other = await gateway.chat(ask('Cancel my subscription today please'));
    expect(other.headers['x-prism-cache']).toBe('miss');
    expect(up.calls).toHaveLength(2);
    expect(rows).toHaveLength(2);
  });

  it('REQ-524: another key never gets an entry, even for the same prompt', async () => {
    const up = scriptedUpstream([ok('one'), ok('two')]);
    const { gateway, rows } = setup(up, {
      keys: { [KEY]: SHOWCASE, [KEY2]: { ...SHOWCASE, id: 'k2' } },
    });
    await gateway.chat(ask('Where is my order?'));
    const other = await gateway.chat(ask('Where is my order?', { apiKey: KEY2 }));
    expect(other.headers['x-prism-cache']).toBe('miss');
    expect(up.calls).toHaveLength(2);
    expect(rows.map((r) => r.scope.keyId)).toEqual(['k1', 'k2']);
    expect(rows[0]?.scope.scopeHash).not.toBe(rows[1]?.scope.scopeHash);
  });

  it.each<[string, (content: string) => ChatRequest]>([
    [
      'another system prompt',
      (c) =>
        ask(c, {
          messages: [
            { role: 'system', content: 'You answer billing questions.' },
            { role: 'user', content: c },
          ],
        }),
    ],
    ['another max_tokens', (c) => ask(c, { maxTokens: 50 })],
    ['another param', (c) => ask(c, { body: { ...ask(c).body, top_p: 0.5 } })],
    ['another alias', (c) => ask(c, { model: 'smart' })],
  ])('REQ-524: %s is another scope, so the same prompt misses', async (_name, variant) => {
    const up = scriptedUpstream([ok('one'), ok('two')]);
    const { gateway } = setup(up);
    await gateway.chat(ask('Where is my order?'));
    const other = await gateway.chat(variant('Where is my order?'));
    expect(other.headers['x-prism-cache']).toBe('miss');
    expect(up.calls).toHaveLength(2);
  });

  it.each<[string, Partial<ChatRequest>, Record<string, VirtualKey> | undefined, number?]>([
    ['a relay key', {}, { [KEY]: { ...VKEY, policy: RELAY_KEY_POLICY } }],
    [
      'a showcase key without the semantic cache',
      {},
      { [KEY]: { ...SHOWCASE, policy: { ...SHOWCASE.policy, semanticCache: false } } },
    ],
    ['temperature above 0', { body: { temperature: 0.7 } }, undefined],
    ['the cache TTL at 0', {}, undefined, 0],
    [
      'a last message that is not the user’s',
      {
        messages: [
          { role: 'user', content: 'Where is my order?' },
          { role: 'assistant', content: 'Let me check.' },
        ],
      },
      undefined,
    ],
  ])('REQ-524: %s never reads or writes the semantic cache', async (_n, over, keys, ttl) => {
    const up = scriptedUpstream([ok('one'), ok('two')]);
    const { gateway, rows, texts } = setup(up, {
      ...(keys === undefined ? {} : { keys }),
      ...(ttl === undefined ? {} : { ttl }),
    });
    await gateway.chat(ask('Where is my order?', over));
    const again = await gateway.chat(ask('Where is my order?', over));
    expect(again.headers['x-prism-cache']).toBe('miss');
    expect(up.calls).toHaveLength(2);
    expect(rows).toEqual([]);
    expect(texts).toEqual([]);
  });

  it.each(['rate_limited', 'budget_exhausted'] as const)(
    'REQ-524: a key refused as %s is refused before any lookup or embedding',
    async (answer) => {
      const up = scriptedUpstream([]);
      const { gateway, texts, rows } = setup(up, { meter: fakeMeter(answer) });
      const reply = await gateway.chat(ask('Where is my order?'));
      expect(reply.status).toBe(answer === 'rate_limited' ? 429 : 402);
      expect(texts).toEqual([]);
      expect(rows).toEqual([]);
    },
  );

  it('REQ-524: a streamed miss stores its answer and a streamed paraphrase is replayed as SSE at no cost', async () => {
    const { gateway, rows, streamer, requests, meter } = setup(scriptedUpstream([]), {
      streams: [
        { events: [delta('it ships'), delta(' today'), finish('stop'), usageChunk(12, 4)] },
      ],
    });
    const first = await gateway.chat(streamed('Where is my order right now?'));
    expect(first.headers['x-prism-cache']).toBe('miss');
    await pipe(first);
    await drained();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.entry).toMatchObject({
      provider: 'alpha',
      body: {
        object: 'chat.completion',
        choices: [
          { message: { role: 'assistant', content: 'it ships today' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      },
      promptTokens: 12,
      completionTokens: 4,
    });

    const second = await gateway.chat(streamed('where is my order now?'));
    expect(second.headers).toMatchObject({
      'x-prism-cache': 'hit',
      'x-prism-cost-usd': '0.000000',
    });
    const writes = await pipe(second);
    expect(streamer.calls).toHaveLength(1);
    expect(writes).toHaveLength(3);
    expect(JSON.parse(dataOf(writes[0]))).toMatchObject({
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: 'it ships today' },
          finish_reason: 'stop',
        },
      ],
    });
    expect(writes[1]).toContain('event: prism.usage');
    expect(JSON.parse(dataOf(writes[1]))).toEqual({
      prompt_tokens: 12,
      completion_tokens: 4,
      cost_usd: '0.000000',
      estimated: false,
    });
    expect(writes[2]).toBe('data: [DONE]\n\n');
    // The hit was admitted, settled at 0 before the replay, and logged once it was written.
    expect(meter.settles.map((x) => x.actualMicros)).toEqual([expect.any(BigInt), 0n]);
    expect(requests.rows.map((r) => [r.status, r.cache, r.cacheHit, r.errorCode])).toEqual([
      [200, 'miss', false, null],
      [200, 'hit', true, null],
    ]);
  });

  it('REQ-524: a streamed and a plain call share entries both ways', async () => {
    const up = scriptedUpstream([ok('plain answer', 9, 2)]);
    const { gateway, streamer } = setup(up, {
      streams: [{ events: [delta('streamed answer'), finish('stop')] }],
    });
    await pipe(await gateway.chat(streamed('Where is my order right now?')));
    await drained();
    const plain = await gateway.chat(ask('where is my order now?'));
    expect(plain.headers['x-prism-cache']).toBe('hit');
    expect(plain.body).toMatchObject({
      choices: [{ message: { content: 'streamed answer' } }],
    });
    expect(plain.body).not.toHaveProperty('usage');

    await gateway.chat(ask('Can I change the delivery address?'));
    const replayed = await pipe(await gateway.chat(streamed('can I change my delivery address?')));
    expect(JSON.parse(dataOf(replayed[0]))).toMatchObject({
      choices: [{ delta: { content: 'plain answer' } }],
    });
    expect(JSON.parse(dataOf(replayed[1]))).toMatchObject({
      prompt_tokens: 9,
      cost_usd: '0.000000',
    });
    expect([up.calls.length, streamer.calls.length]).toEqual([1, 1]);
  });

  it.each<[string, StreamScript, { abortAfter?: number }]>([
    [
      'a tool call',
      {
        events: [
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1' }] } }] },
          delta('and text'),
          finish('tool_calls'),
        ],
      },
      {},
    ],
    ['a broken stream', { events: [delta('it ships')], breakWith: 'unavailable' }, {}],
    [
      'a client that left',
      { events: [delta('it'), delta(' ships'), finish('stop')] },
      { abortAfter: 1 },
    ],
    [
      'a client that left during the usage event',
      { events: [delta('it'), delta(' ships'), finish('stop')] },
      { abortAfter: 4 },
    ],
    ['an empty answer', { events: [finish('stop')] }, {}],
  ])('REQ-524: a streamed answer with %s is not stored', async (_name, script, opts) => {
    const { gateway, rows } = setup(scriptedUpstream([]), { streams: [script] });
    const ctl = new AbortController();
    const reply = await gateway.chat(streamed('Where is my order?', ctl.signal));
    await pipe(reply, { ctl, ...opts });
    await drained();
    expect(rows).toEqual([]);
  });

  it('REQ-524: a client that stops reading a replayed hit is closed and logged as client_stalled', async () => {
    const { gateway, requests, meter } = setup(scriptedUpstream([]), {
      streams: [{ events: [delta('it ships today'), finish('stop')] }],
      streamIdleMs: 20,
    });
    await pipe(await gateway.chat(streamed('Where is my order right now?')));
    await drained();
    const writes = await pipe(await gateway.chat(streamed('where is my order now?')), {
      stallAfter: 1,
    });
    expect(writes.closed).toBe(1);
    // One row and one settle for the hit, whatever the client did.
    expect(requests.rows).toHaveLength(2);
    expect(meter.settles.map((x) => x.actualMicros)).toEqual([expect.any(BigInt), 0n]);
    expect(requests.rows.at(-1)).toMatchObject({ cache: 'hit', errorCode: 'client_stalled' });
  });

  it.each([
    ['before the replay starts', 0],
    ['after the first chunk', 1],
  ])(
    'REQ-524: a client that leaves a replayed hit %s is logged as client_closed',
    async (_n, after) => {
      const { gateway, requests, meter } = setup(scriptedUpstream([]), {
        streams: [{ events: [delta('it ships today'), finish('stop')] }],
      });
      await pipe(await gateway.chat(streamed('Where is my order right now?')));
      await drained();
      const ctl = new AbortController();
      const reply = await gateway.chat(streamed('where is my order now?', ctl.signal));
      expect(reply.headers['x-prism-cache']).toBe('hit');
      if (after === 0) ctl.abort();
      // The route's sink resolves quietly after a disconnect, as this one does.
      const writes = await pipe(reply, after === 0 ? {} : { ctl, abortAfter: after });
      expect(writes).toHaveLength(after);
      expect(requests.rows).toHaveLength(2);
      expect(requests.rows.at(-1)).toMatchObject({ cache: 'hit', errorCode: 'client_closed' });
      expect(meter.settles.map((x) => x.actualMicros)).toEqual([expect.any(BigInt), 0n]);
    },
  );

  it('REQ-524: a replay whose sink fails is logged as internal and the error goes to the route', async () => {
    const { gateway, requests } = setup(scriptedUpstream([]), {
      streams: [{ events: [delta('it ships today'), finish('stop')] }],
    });
    await pipe(await gateway.chat(streamed('Where is my order right now?')));
    await drained();
    const reply = await gateway.chat(streamed('where is my order now?'));
    await expect(
      reply.stream?.pipe({
        write: () => Promise.reject(new Error('socket bug')),
        close: () => undefined,
      }),
    ).rejects.toThrow('socket bug');
    expect(requests.rows.at(-1)).toMatchObject({ cache: 'hit', errorCode: 'internal' });
  });

  it('REQ-524: a stored tool call is replayed with its index, and missing token counts are marked estimated', async () => {
    const toolCall = { id: 'c1', type: 'function', function: { name: 'track', arguments: '{}' } };
    const up = scriptedUpstream([
      {
        kind: 'ok',
        body: {
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: null, tool_calls: [toolCall] },
              finish_reason: 'tool_calls',
            },
          ],
        },
        usage: undefined,
      },
    ]);
    const { gateway } = setup(up);
    await gateway.chat(ask('Where is my order right now?'));
    const writes = await pipe(await gateway.chat(streamed('where is my order now?')));
    expect(JSON.parse(dataOf(writes[0]))).toMatchObject({
      choices: [
        {
          delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, ...toolCall }] },
          finish_reason: 'tool_calls',
        },
      ],
    });
    expect(JSON.parse(dataOf(writes[1]))).toMatchObject({ estimated: true, cost_usd: '0.000000' });
  });

  it('REQ-524: an empty tool_calls list on every delta still stores the text', async () => {
    const empty = (content: string) => ({
      choices: [{ index: 0, delta: { content, tool_calls: [] } }],
    });
    const { gateway, rows } = setup(scriptedUpstream([]), {
      streams: [{ events: [empty('it ships'), empty(' today'), finish('stop')] }],
    });
    await pipe(await gateway.chat(streamed('Where is my order?')));
    await drained();
    expect(rows).toHaveLength(1);
  });

  it.each<[string, Partial<ChatRequest>, Record<string, VirtualKey> | undefined]>([
    [
      'a showcase key without the semantic cache',
      {},
      { [KEY]: { ...SHOWCASE, policy: { ...SHOWCASE.policy, semanticCache: false } } },
    ],
    ['temperature above 0', { body: { temperature: 0.7, stream: true } }, undefined],
  ])(
    'REQ-524: a streamed call with %s never reads or writes the semantic cache',
    async (_n, over, keys) => {
      const script: StreamScript = { events: [delta('it ships today'), finish('stop')] };
      const { gateway, rows, texts, streamer } = setup(scriptedUpstream([]), {
        streams: [script, script],
        ...(keys === undefined ? {} : { keys }),
      });
      for (const text of ['Where is my order right now?', 'where is my order now?']) {
        await pipe(await gateway.chat({ ...streamed(text), ...over }));
      }
      await drained();
      expect(streamer.calls).toHaveLength(2);
      expect([rows, texts]).toEqual([[], []]);
    },
  );

  it('REQ-524: the exact-match cache answers first; a paraphrase it misses goes to the semantic cache', async () => {
    const up = scriptedUpstream([ok('it ships today')]);
    const cache = fakeCache();
    const { gateway, texts, rows } = setup(up, { cache });
    await gateway.chat(ask('Where is my order right now?', { cacheAllowed: true }));
    // A paid miss is stored in both.
    expect(cache.puts).toHaveLength(1);
    expect(rows).toHaveLength(1);
    const same = await gateway.chat(ask('Where is my order right now?', { cacheAllowed: true }));
    expect(same.headers['x-prism-cache']).toBe('hit');
    expect(texts).toHaveLength(1);
    const paraphrase = await gateway.chat(ask('where is my order now?', { cacheAllowed: true }));
    expect(paraphrase.headers['x-prism-cache']).toBe('hit');
    expect(texts).toHaveLength(2);
    expect(up.calls).toHaveLength(1);
  });

  it.each(['read', 'embed'] as const)(
    'REQ-524: a failed %s is a miss with a warning, the answer is paid and nothing is stored',
    async (fail) => {
      const up = scriptedUpstream([ok('one')]);
      const { gateway, rows, warnings } = setup(up, { fail });
      const reply = await gateway.chat(ask('Where is my order?'));
      expect(reply.status).toBe(200);
      expect(reply.headers['x-prism-cache']).toBe('miss');
      expect(up.calls).toHaveLength(1);
      expect(rows).toEqual([]);
      expect(warnings).toEqual(['semantic cache lookup failed']);
    },
  );

  it('REQ-524: a failed write is logged and the paid answer still goes back', async () => {
    const up = scriptedUpstream([ok('one')]);
    const { gateway, warnings } = setup(up, { fail: 'write' });
    const reply = await gateway.chat(ask('Where is my order?'));
    expect(reply.status).toBe(200);
    expect(warnings).toEqual(['semantic cache write failed']);
  });

  it('REQ-524: a failed upstream call stores nothing', async () => {
    const up = scriptedUpstream([failed('rejected', 400), failed('rejected', 400)]);
    const { gateway, rows } = setup(up);
    const reply = await gateway.chat(ask('Where is my order?'));
    expect(reply.status).not.toBe(200);
    expect(rows).toEqual([]);
  });

  it('REQ-524: the best match at or above the threshold wins, and a row of another width is skipped', async () => {
    const embedder = createFakeEmbedder(256);
    const { store, rows } = memoryStore();
    const warnings: string[] = [];
    const semantic = createSemanticCache(
      { threshold: 0.5, candidates: 10 },
      {
        store,
        embedder,
        log: { warn: (_f, m) => warnings.push(m), info: () => undefined },
        now: () => 0,
      },
    );
    const q = (text: string) => {
      const query = semantic.query({
        keyId: 'k1',
        alias: 'fast',
        maxTokens: 10,
        messages: [{ role: 'user', content: text }],
        body: {},
      });
      if (query === undefined) throw new Error('no query');
      return query;
    };
    const answer = (content: string) => ({
      provider: 'alpha',
      model: 'alpha-small',
      body: { content },
      promptTokens: 1,
      completionTokens: 1,
    });
    // Stored straight into the store, so the first entry can't answer the second's lookup.
    for (const [text, content] of [
      ['where is my order', 'close'],
      ['where is my order today please', 'closer'],
    ] as const) {
      const query = q(text);
      await store.put(
        query.scope,
        { ...answer(content), promptHash: query.promptHash, embedding: await embedder.embed(text) },
        TTL,
      );
    }
    const narrow = q('where is my order today');
    await store.put(
      narrow.scope,
      { ...answer('wrong width'), promptHash: 'f'.repeat(64), embedding: new Float32Array(3) },
      TTL,
    );
    const found = await semantic.find(narrow, 'r');
    expect(found.hit?.entry.body).toEqual({ content: 'closer' });
    expect(found.hit?.exact).toBe(false);
    expect(rows).toHaveLength(3);
    expect(warnings).toEqual([]);
    expect(
      semantic.query({
        keyId: 'k1',
        alias: 'fast',
        maxTokens: 1,
        messages: [{ role: 'user', content: ' \n ' }],
        body: {},
      }),
    ).toBeUndefined();
  });

  it('REQ-524: a winner that expires between the vector read and the body read is a miss with a probe', async () => {
    const embedder = createFakeEmbedder(64);
    const { store } = memoryStore();
    const asked: string[] = [];
    const gone: SemanticStore = {
      ...store,
      entry: (_scope, id) => {
        asked.push(id);
        return Promise.resolve(undefined);
      },
    };
    const semantic = createSemanticCache(
      { threshold: 0.5, candidates: 10 },
      {
        store: gone,
        embedder,
        log: { warn: () => undefined, info: () => undefined },
        now: () => 0,
      },
    );
    const query = semantic.query({
      keyId: 'k1',
      alias: 'fast',
      maxTokens: 10,
      messages: [{ role: 'user', content: 'where is my order now' }],
      body: {},
    });
    if (query === undefined) throw new Error('no query');
    await store.put(
      query.scope,
      {
        provider: 'alpha',
        model: 'alpha-small',
        body: {},
        promptTokens: 1,
        completionTokens: 1,
        promptHash: 'e'.repeat(64),
        embedding: await embedder.embed('where is my order'),
      },
      TTL,
    );
    const found = await semantic.find(query, 'r');
    expect(asked).toEqual(['1']);
    expect(found.hit).toBeUndefined();
    expect(found.probe?.query).toBe(query);
  });
});
