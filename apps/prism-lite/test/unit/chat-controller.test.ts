import { describe, expect, it } from 'vitest';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type { ChatRequest, GatewayService } from '../../src/services/gateway-service.js';

function capture() {
  const seen: ChatRequest[] = [];
  const gateway: GatewayService = {
    chat(req) {
      seen.push(req);
      return Promise.resolve({ status: 200, headers: {}, body: {} });
    },
  };
  return { seen, controller: createChatController(gateway) };
}

const headers =
  (h: Readonly<Record<string, string>>) =>
  (name: string): string | undefined =>
    h[name];

const BODY = { model: 'fast', messages: [{ role: 'user', content: 'hi' }] };

describe('chat controller', () => {
  it('REQ-121: reads the key, deadline, idempotency key and both trace ids from headers', async () => {
    const { seen, controller } = capture();
    await controller.completions({
      body: { ...BODY, max_tokens: 50, temperature: 0.2 },
      header: headers({
        authorization: 'Bearer pk_abc',
        'x-prism-timeout-ms': '1500',
        'idempotency-key': 'run-1:2',
        'x-relay-trace-id': 'trace-1',
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      }),
    });
    expect(seen[0]).toMatchObject({
      apiKey: 'pk_abc',
      model: 'fast',
      maxTokens: 50,
      deadlineMs: 1_500,
      idempotencyKey: 'run-1:2',
      traceId: 'trace-1',
      otelTraceId: '0123456789abcdef0123456789abcdef',
    });
    // Listed fields are forwarded; model and max_tokens are set per target by the gateway.
    expect(seen[0]?.body).toEqual({ messages: BODY.messages, temperature: 0.2 });
  });

  it('REQ-523: passes stream and the abort signal on, and forwards neither stream field', async () => {
    const { seen, controller } = capture();
    const signal = new AbortController().signal;
    await controller.completions({
      body: { ...BODY, stream: true, stream_options: { include_usage: false } },
      header: headers({}),
      signal,
    });
    expect(seen[0]).toMatchObject({ stream: true, signal });
    expect(seen[0]?.body).toEqual({ messages: BODY.messages });
    await controller.completions({ body: { ...BODY, stream: false }, header: headers({}) });
    expect(seen[1]?.stream).toBe(false);
  });

  it.each([
    ['allow', true],
    ['ALLOW', true],
    ['deny', false],
    [undefined, false],
  ])(
    'REQ-280: x-prism-cache %s opts the call into the cache only when it says allow',
    async (v, allowed) => {
      const { seen, controller } = capture();
      await controller.completions({
        body: BODY,
        header: headers(v === undefined ? {} : { 'x-prism-cache': v }),
      });
      expect(seen[0]?.cacheAllowed).toBe(allowed);
    },
  );

  it.each([
    ['no scheme', 'pk_abc'],
    ['Basic', 'Basic pk_abc'],
    ['an empty Bearer', 'Bearer '],
  ])('REQ-122: %s gives no key', async (_n, authorization) => {
    const { seen, controller } = capture();
    await controller.completions({ body: BODY, header: headers({ authorization }) });
    expect(seen[0]?.apiKey).toBeUndefined();
  });

  it.each(['-5', '1.5', 'abc', '99999999999999999999'])(
    'REQ-128: ignores a deadline header of %s',
    async (v) => {
      const { seen, controller } = capture();
      await controller.completions({ body: BODY, header: headers({ 'x-prism-timeout-ms': v }) });
      expect(seen[0]?.deadlineMs).toBeUndefined();
    },
  );

  it('REQ-422: reads x-prism-cache-scope, and marks a malformed one so the call is not cached', async () => {
    const { seen, controller } = capture();
    const scoped = (scope?: string) =>
      controller.completions({
        body: BODY,
        header: headers({
          'x-prism-cache': 'allow',
          ...(scope === undefined ? {} : { 'x-prism-cache-scope': scope }),
        }),
      });
    await scoped('ws_a');
    await scoped('ws a; drop');
    await scoped();
    expect(seen.map((r) => r.cacheScope)).toEqual(['ws_a', null, undefined]);
  });

  it('REQ-126: bounds the correlation headers and drops a malformed traceparent', async () => {
    const { seen, controller } = capture();
    await controller.completions({
      body: BODY,
      header: headers({
        'idempotency-key': 'k'.repeat(500),
        'x-relay-trace-id': 't'.repeat(100),
        traceparent: 'not-a-traceparent',
      }),
    });
    expect(seen[0]?.idempotencyKey).toHaveLength(200);
    expect(seen[0]?.traceId).toHaveLength(64);
    expect(seen[0]?.otelTraceId).toBeUndefined();
  });

  it.each([
    ['no model', { messages: BODY.messages }],
    ['no messages', { model: 'fast', messages: [] }],
    ['a non-string content', { model: 'fast', messages: [{ role: 'user', content: 3 }] }],
    ['stream_options without streaming', { ...BODY, stream_options: { include_usage: true } }],
    ['an unknown stream option', { ...BODY, stream: true, stream_options: { chunk: 1 } }],
    ['a zero max_tokens', { ...BODY, max_tokens: 0 }],
    ['a non-object', 'hello'],
    ['n above 1', { ...BODY, n: 20 }],
    ['max_completion_tokens', { ...BODY, max_completion_tokens: 10_000 }],
    ['tools', { ...BODY, tools: [{ type: 'function' }] }],
    ['an unknown field', { ...BODY, logit_bias: { 1: 100 } }],
    [
      'an extra message field',
      { model: 'fast', messages: [{ role: 'user', content: 'hi', name: 'x' }] },
    ],
    ['an unknown role', { model: 'fast', messages: [{ role: 'tool', content: 'hi' }] }],
  ])('REQ-121: %s is a 400 invalid_request that never reaches the gateway', async (_n, body) => {
    const { seen, controller } = capture();
    const reply = await controller.completions({ body, header: headers({}) });
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ error: { code: 'invalid_request' } });
    expect(seen).toHaveLength(0);
  });

  it('REQ-121: a 400 names the bad fields but never echoes their values', async () => {
    const { controller } = capture();
    const reply = await controller.completions({
      body: { ...BODY, n: 20, secret_field: 'sk-should-not-echo' },
      header: headers({}),
    });
    const text = JSON.stringify(reply.body);
    expect(text).toContain('secret_field');
    expect(text).not.toContain('sk-should-not-echo');
  });
});
