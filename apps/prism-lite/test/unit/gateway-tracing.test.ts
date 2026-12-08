import { context, trace } from '@opentelemetry/api';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { NO_TRACING, type GatewayTracer } from '../../src/domain/tracing.js';
import { startTracing, type Tracing } from '../../src/observability/tracing.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import type { UpstreamResult } from '../../src/services/ports.js';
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
      'x-relay-trace-id': 'run-7f3a',
    });
    expect(res.statusCode).toBe(200);

    const server = only('POST /v1/chat/completions');
    expect(server.spanContext().traceId).toBe(TRACE);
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
    // The request span outlives the open: it closes only once the last event went out.
    expect(server.endTime[0] * 1e9 + server.endTime[1]).toBeGreaterThanOrEqual(
      second.endTime[0] * 1e9 + second.endTime[1],
    );
    expect(JSON.stringify(collected.spans.map((s) => s.attributes))).not.toContain(ANSWER);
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

  it('REQ-425: a refused call still ends its span with the status and no upstream span', async () => {
    const app = appWith([], tracing.tracer);
    const res = await chat(app, { authorization: 'Bearer pk_nobody_0123456789abcdef0123456789ab' });
    expect(res.statusCode).toBe(401);
    expect(only('POST /v1/chat/completions').attributes['http.response.status_code']).toBe(401);
    expect(collected.spans).toHaveLength(1);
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
