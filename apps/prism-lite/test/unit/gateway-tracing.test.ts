import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { context, trace } from '@opentelemetry/api';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { NO_TRACING, type GatewayTracer } from '../../src/domain/tracing.js';
import { startTracing, type Tracing } from '../../src/observability/tracing.js';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import { createConnectionHealth } from '../../src/domain/connection-health.js';
import { createGatewayService, type GatewayDeps } from '../../src/services/gateway-service.js';
import type { StreamEvent, StreamingUpstream, UpstreamResult } from '../../src/services/ports.js';
import { spanCollector, type FinishedSpan } from '../support/span-collector.js';
import type { VirtualKey } from '../../src/domain/keys.js';
import {
  delta,
  failed,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedStreamer,
  scriptedUpstream,
  usageChunk,
  VKEY,
  type StreamScript,
} from '../support/fakes.js';

const collected = spanCollector();
let tracing: Tracing;
const apps: { close(): Promise<unknown> }[] = [];

beforeAll(() => {
  tracing = startTracing({
    enabled: true,
    endpoint: 'http://127.0.0.1:1',
    serviceName: 'prism-lite',
    spanProcessor: collected.processor,
  });
});
afterAll(async () => {
  await tracing.shutdown();
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  collected.spans.length = 0;
});

const PROMPT = 'please summarise ticket 4411 for alice@example.com';
const ANSWER = 'the private answer text';

const STREAM_KEY = 'pk_stream_0123456789abcdef0123456789abcd';
const SVKEY: VirtualKey = {
  ...VKEY,
  id: 'k-stream',
  policy: { origin: 'showcase', maxRetries: 0, semanticCache: false, stream: true },
};

function appWith(
  results: readonly UpstreamResult[],
  tracer: GatewayTracer,
  streams: readonly StreamScript[] = [],
  more: Partial<GatewayDeps> = {},
) {
  const gateway = createGatewayService(
    {
      attemptTimeoutMs: 1_000,
      minAttemptMs: 100,
      defaultMaxTokens: 256,
      holdGraceMs: 30_000,
      streamIdleMs: 2_000,
      streamMaxMs: 60_000,
    },
    {
      keys: fakeKeys({ [KEY]: VKEY, [STREAM_KEY]: SVKEY }),
      streamer: scriptedStreamer(streams),
      meter: fakeMeter(),
      upstream: scriptedUpstream(results),
      requests: memoryLog(),
      log: { warn: () => undefined, info: () => undefined },
      newId: () => 'res-1',
      now: () => 0,
      tracer,
      ...more,
    },
  );
  const app = buildApp({
    logger: pino({ level: 'silent' }),
    chat: createChatController(gateway),
    tracer,
  });
  apps.push(app);
  return app;
}

function chat(
  app: ReturnType<typeof appWith>,
  headers: Record<string, string> = {},
  stream = false,
) {
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${stream ? STREAM_KEY : KEY}`, ...headers },
    payload: {
      model: 'fast',
      messages: [{ role: 'user', content: PROMPT }],
      max_tokens: 64,
      ...(stream ? { stream: true } : {}),
    },
  });
}

const named = (name: string): FinishedSpan[] => collected.spans.filter((s) => s.name === name);

function only(name: string): FinishedSpan {
  const spans = named(name);
  expect(spans).toHaveLength(1);
  const [span] = spans;
  if (span === undefined) throw new Error(`no ${name} span`);
  return span;
}

describe('gateway tracing (REQ-425)', () => {
  const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
  const PARENT = '00f067aa0ba902b7';

  it('REQ-425: the request span joins the caller trace, with a client span per upstream attempt', async () => {
    const app = appWith([failed('unavailable', 503), ok(ANSWER)], tracing.tracer);
    const res = await chat(app, {
      // Not sampled: the gateway still records its spans in the caller's trace.
      traceparent: `00-${TRACE}-${PARENT}-00`,
      // Caller-chosen free text: it must not ride along on every exported span.
      tracestate: 'vendor=ticket-4411-alice',
      'x-relay-trace-id': 'run-7f3a',
    });
    expect(res.statusCode).toBe(200);

    const server = only('POST /v1/chat/completions');
    expect(server.spanContext().traceId).toBe(TRACE);
    // Sampled, whatever the caller's flag said.
    expect(server.spanContext().traceFlags).toBe(1);
    for (const span of collected.spans) expect(span.spanContext().traceState).toBeUndefined();
    expect(server.parentSpanContext?.spanId).toBe(PARENT);
    expect(server.attributes).toMatchObject({
      'http.route': '/v1/chat/completions',
      'http.response.status_code': 200,
      'gen_ai.operation.name': 'chat',
      'relay.trace_id': 'run-7f3a',
      'prism.cache': 'miss',
      'prism.fallback': 'true',
    });

    const [first, second] = [only('chat alpha-small'), only('chat beta-small')];
    for (const span of [first, second]) {
      expect(span.spanContext().traceId).toBe(TRACE);
      expect(span.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    }
    expect(first.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'alpha',
      'gen_ai.request.model': 'alpha-small',
      'gen_ai.request.max_tokens': 64,
      'prism.attempt': 1,
      'prism.outcome': 'unavailable',
      'http.response.status_code': 503,
      'error.type': 'unavailable',
    });
    expect(first.status.code).toBe(2);
    expect(second.attributes).toMatchObject({
      'gen_ai.provider.name': 'beta',
      'gen_ai.request.model': 'beta-small',
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.output_tokens': 5,
      'prism.attempt': 2,
      'prism.outcome': 'ok',
    });
    expect(second.attributes['error.type']).toBeUndefined();
  });

  it('REQ-425: a stream has a client span per opening attempt and its request span ends with the stream', async () => {
    const app = appWith([], tracing.tracer, [
      failed('unavailable', 502),
      { events: [delta(ANSWER), usageChunk(3, 2)] },
    ]);
    const res = await chat(app, {}, true);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('[DONE]');
    const server = only('POST /v1/chat/completions');
    expect(server.attributes).toMatchObject({ 'http.response.status_code': 200 });
    const [first, second] = [only('chat alpha-small'), only('chat beta-small')];
    expect(first.attributes).toMatchObject({
      'prism.stream': true,
      'prism.outcome': 'unavailable',
      'error.type': 'unavailable',
    });
    expect(second.attributes).toMatchObject({
      'prism.stream': true,
      'prism.outcome': 'open',
      'prism.attempt': 2,
      'gen_ai.request.max_tokens': 64,
    });
    for (const span of [first, second])
      expect(span.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    expect(JSON.stringify(collected.spans.map((s) => s.attributes))).not.toContain(ANSWER);
  });

  it('REQ-425: the request span stays open until the last stream event, past the attempt span', async () => {
    const event = (data: Record<string, unknown>): StreamEvent => ({
      raw: JSON.stringify(data),
      data,
    });
    // The tail arrives 60 ms after the stream opened.
    const slow: StreamingUpstream = {
      stream: () =>
        Promise.resolve({
          kind: 'open',
          first: event(delta('a')),
          rest: (async function* () {
            await new Promise((r) => setTimeout(r, 60));
            yield event(usageChunk(1, 1));
          })(),
          cancel: () => undefined,
        }),
    };
    const app = appWith([], tracing.tracer, [], { streamer: slow });
    expect((await chat(app, {}, true)).statusCode).toBe(200);
    const ms = (t: readonly [number, number]) => t[0] * 1_000 + t[1] / 1e6;
    const server = only('POST /v1/chat/completions');
    const attempt = only('chat alpha-small');
    expect(ms(server.endTime) - ms(attempt.endTime)).toBeGreaterThanOrEqual(50);
  });

  it('REQ-425: a workspace route records connection attempts and every skipped step through the service', async () => {
    const ws = '1f6c9a3e-0b5d-4e7a-9c2f-3d4e5f6a7b8c';
    const open = '7d3f0a64-3f7b-4f2e-9a43-1c1d2e3f4a5b';
    const live = '2a1b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    const gone = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    const health = createConnectionHealth(
      { trip: true, failures: 1, coolDownMs: 60_000, windowMs: 300_000 },
      () => 0,
    );
    health.record(ws, open, 'failed', 10, false);
    const steps = [open, gone, live].map((connectionId) => ({
      connectionId,
      model: 'vendor/smart',
      timeoutMs: 5_000,
      fallback: true,
    }));
    const app = appWith([], tracing.tracer, [], {
      keys: fakeKeys({ [KEY]: { ...VKEY, workspaceId: ws, allowedModels: ['smart'] } }),
      health,
      routes: {
        find: () =>
          Promise.resolve({
            alias: 'smart',
            version: 3,
            steps,
            retired: false,
            createdAt: '2026-12-08T10:00:00.000000Z',
          }),
      },
      connections: {
        resolve: (_ws, selector) => {
          const id = selector.split('/')[0] ?? '';
          return Promise.resolve(
            id === gone
              ? undefined
              : {
                  target: {
                    provider: id,
                    vendor: 'example',
                    model: 'vendor/smart',
                    price: { inputPerMillion: 1_000_000n, outputPerMillion: 1_000_000n },
                  },
                  dataControls: { region: null, zeroRetention: false, dataCollection: null },
                  structuredOutput: true,
                  call: () => Promise.resolve(ok(ANSWER)),
                },
          );
        },
      },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${KEY}` },
      payload: { model: 'smart', messages: [{ role: 'user', content: PROMPT }] },
    });
    expect(res.statusCode).toBe(200);
    const server = only('POST /v1/chat/completions');
    expect(server.attributes).toMatchObject({ 'prism.route_version': '3' });
    expect(
      server.events.map((e) => [e.attributes?.['prism.target'], e.attributes?.['prism.reason']]),
    ).toEqual([
      [gone, 'unavailable'],
      [open, 'circuit_open'],
    ]);
    expect(only('chat vendor/smart').attributes).toMatchObject({
      'gen_ai.provider.name': 'example',
      'prism.connection_id': live,
      'prism.route_step': 2,
      'prism.attempt': 1,
      'prism.outcome': 'ok',
    });
  });

  it('REQ-425: with tracing on, no traceparent or trace id goes out to a model provider', async () => {
    let seen: IncomingHttpHeaders = {};
    const provider = createServer((req, res) => {
      seen = req.headers;
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [{ index: 0, message: { role: 'assistant', content: 'x' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
      });
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const { port } = address;
    try {
      const upstream = createUpstreamClient({
        baseUrls: { alpha: `http://127.0.0.1:${String(port)}/v1`, beta: 'http://127.0.0.1:1/v1' },
        apiKey: 'mock-key',
        maxResponseBytes: 65_536,
      });
      const app = appWith([], tracing.tracer, [], { upstream });
      const res = await chat(app, {
        traceparent: `00-${TRACE}-${PARENT}-01`,
        'x-relay-trace-id': 'run-7f3a',
      });
      expect(res.statusCode).toBe(200);
      expect(only('chat alpha-small').spanContext().traceId).toBe(TRACE);
      for (const name of ['traceparent', 'tracestate', 'x-relay-trace-id', 'baggage'])
        expect(seen[name]).toBeUndefined();
    } finally {
      provider.close();
    }
  });

  it('REQ-425: no span carries prompt or answer text, the key, or a relay id that is not id-shaped', async () => {
    const app = appWith([ok(ANSWER)], tracing.tracer);
    await chat(app, { 'x-relay-trace-id': 'run 1; drop table' });
    const values = collected.spans.flatMap((s) => [
      ...Object.values(s.attributes).map(String),
      ...s.events.flatMap((e) => Object.values(e.attributes ?? {}).map(String)),
    ]);
    expect(values.length).toBeGreaterThan(0);
    for (const text of [PROMPT, ANSWER, KEY, 'alice@example.com', 'drop table']) {
      expect(values.some((v) => v.includes(text))).toBe(false);
    }
    expect(only('POST /v1/chat/completions').attributes['relay.trace_id']).toBeUndefined();
  });

  it('REQ-425: without a traceparent the request starts its own trace', async () => {
    const app = appWith([ok()], tracing.tracer);
    await chat(app);
    const server = only('POST /v1/chat/completions');
    expect(server.parentSpanContext).toBeUndefined();
    expect(only('chat alpha-small').spanContext().traceId).toBe(server.spanContext().traceId);
  });

  it('REQ-425: a caller without a valid key exports no span, whatever traceparent it sent', async () => {
    const app = appWith([], tracing.tracer);
    const res = await chat(app, {
      authorization: 'Bearer pk_nobody_0123456789abcdef0123456789ab',
      traceparent: `00-${TRACE}-${PARENT}-01`,
    });
    expect(res.statusCode).toBe(401);
    // The body is checked before the key, so a junk body with no key at all is a 400.
    const junk = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { traceparent: `00-${TRACE}-${PARENT}-01`, 'x-prism-route-version': 'abc' },
      payload: { model: 'fast' },
    });
    expect(junk.statusCode).toBe(400);
    expect(collected.spans).toHaveLength(0);
  });

  it('REQ-425: a stream that breaks after its 200 marks the request span as failed', async () => {
    const app = appWith([], tracing.tracer, [
      { events: [delta('a'), delta('b')], breakWith: 'unavailable' },
    ]);
    expect((await chat(app, {}, true)).statusCode).toBe(200);
    const server = only('POST /v1/chat/completions');
    expect(server.attributes['http.response.status_code']).toBe(200);
    expect(server.attributes['prism.stream_failed']).toBe(true);
    expect(server.attributes['error.type']).toBe('upstream_unavailable');
    expect(server.status.code).toBe(2);
  });

  it('REQ-425: a caller that left is marked, and the 5xx it was answered with is not an error', async () => {
    await tracing.tracer.request({}, {}, (span) => {
      span.annotate({ 'http.response.status_code': 504, 'prism.client_closed': true });
      return Promise.resolve();
    });
    const server = only('POST /v1/chat/completions');
    expect(server.attributes['prism.client_closed']).toBe(true);
    expect(server.status.code).toBe(0);
  });

  it('REQ-425: a refused keyed call keeps its span with the status and no upstream span', async () => {
    const app = appWith([failed('rejected', 400)], tracing.tracer);
    const res = await chat(app);
    expect(res.statusCode).toBe(422);
    expect(only('POST /v1/chat/completions').attributes['http.response.status_code']).toBe(422);
    expect(only('chat alpha-small').attributes).toMatchObject({
      'prism.outcome': 'rejected',
      'http.response.status_code': 400,
    });
  });

  it('REQ-425: a connection attempt names the provider and connection, a skipped step is an event', async () => {
    const id = '7d3f0a64-3f7b-4f2e-9a43-1c1d2e3f4a5b';
    await tracing.tracer.request({}, {}, () => {
      tracing.tracer.skipped({ provider: id, model: 'vendor/smart' }, 'circuit_open');
      tracing.tracer
        .upstream({
          target: { provider: id, vendor: 'openai', model: 'vendor/smart' },
          connection: true,
          attempt: 1,
          stream: true,
          maxTokens: 32,
          routeStep: 2,
        })
        .end({ outcome: 'open', status: 200 });
      return Promise.resolve();
    });
    const server = only('POST /v1/chat/completions');
    expect(server.events.map((e) => [e.name, e.attributes])).toEqual([
      [
        'route step skipped',
        {
          'gen_ai.request.model': 'vendor/smart',
          'prism.target': id,
          'prism.reason': 'circuit_open',
        },
      ],
    ]);
    const leg = only('chat vendor/smart');
    expect(leg.attributes).toMatchObject({
      'gen_ai.provider.name': 'openai',
      'prism.connection_id': id,
      'prism.route_step': 2,
      'prism.stream': true,
      'prism.outcome': 'open',
    });
    expect(leg.status.code).toBe(0);
  });

  it('REQ-425: a throw inside the request ends the span as an error with the class only', async () => {
    await expect(
      tracing.tracer.request({}, {}, () => Promise.reject(new TypeError('secret detail'))),
    ).rejects.toThrow('secret detail');
    const server = only('POST /v1/chat/completions');
    expect(server.attributes['error.type']).toBe('TypeError');
    expect(server.attributes['http.response.status_code']).toBe(500);
    expect(server.status).toEqual({ code: 2 });
    expect(trace.getSpan(context.active())).toBeUndefined();
  });

  it('REQ-425: tracing is off unless OTEL_ENABLED, and off traces nothing', async () => {
    const off = startTracing({ enabled: false, endpoint: 'http://127.0.0.1:1', serviceName: 'x' });
    expect(off.tracer).toBe(NO_TRACING);
    expect(await off.shutdown()).toBe('flushed');
    const app = appWith([ok()], NO_TRACING);
    expect((await chat(app)).statusCode).toBe(200);
    expect(collected.spans).toHaveLength(0);
  });
});
