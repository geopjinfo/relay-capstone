import { SpanStatusCode } from '@opentelemetry/api';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeAiProvider } from '@relay/engine/testing';
import type { AiProvider, AiRequest } from '@relay/engine';
import {
  CAPTURED_TEXT_CHARS,
  startTracing,
  tracedAiProvider,
  type AiSpanOptions,
  type Tracing,
} from '../../../src/observability/tracing.js';
import { spanCollector } from '../../support/span-collector.js';

const collected = spanCollector();
let tracing: Tracing;
beforeAll(() => {
  tracing = startTracing({
    enabled: true,
    endpoint: 'http://localhost:4318',
    serviceName: 'relay-worker-genai-test',
    spanProcessor: collected.processor,
  });
});
afterAll(async () => {
  await tracing.shutdown();
});
beforeEach(() => {
  collected.spans.length = 0;
});

const ANSWER = '{"category":"refund_request"}';
const request: AiRequest = {
  model: 'gpt-test-2026-01-01',
  messages: [
    { role: 'system', content: 'Classify the ticket.' },
    { role: 'user', content: 'customer@example.com wants a refund' },
  ],
  temperature: 0,
  maxTokens: 256,
  deadlineMs: 1_000,
  outputSchema: { type: 'object' },
  callPhase: 'first',
};
const fake = (): AiProvider => new FakeAiProvider({ mode: 'canned', text: ANSWER });
const options = (over: Partial<AiSpanOptions> = {}): AiSpanOptions => ({
  provider: 'direct',
  baseUrl: 'https://api.example.test/v1',
  captureContent: false,
  ...over,
});

async function oneCall(opts: AiSpanOptions, req: AiRequest = request) {
  await tracedAiProvider(fake(), opts).complete(req, new AbortController().signal);
  const span = collected.spans.find((s) => s.name === 'ai.complete');
  if (span === undefined) throw new Error('no ai.complete span');
  return span;
}

describe('REQ-377: GenAI attributes on ai.complete', () => {
  it('REQ-377: the span carries the GenAI request, response and usage attributes', async () => {
    const span = await oneCall(options());
    expect(span.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'gpt-test-2026-01-01',
      'gen_ai.request.temperature': 0,
      'gen_ai.request.max_tokens': 256,
      'gen_ai.output.type': 'json',
      'relay.ai.call_phase': 'first',
      'server.address': 'api.example.test',
      'server.port': 443,
      'gen_ai.response.finish_reasons': ['stop'],
    });
    expect(typeof span.attributes['gen_ai.response.model']).toBe('string');
    expect(typeof span.attributes['gen_ai.usage.input_tokens']).toBe('number');
    expect(typeof span.attributes['gen_ai.usage.output_tokens']).toBe('number');
  });

  it.each([
    ['prism', 'http://prism:8080/v1', 'relay.prism', 'prism', 8080],
    ['mock', 'http://mock-llm/v1', 'relay.mock', 'mock-llm', 80],
  ] as const)(
    'REQ-377: a %s worker names its provider as Relay’s own, with the server it calls',
    async (provider, baseUrl, name, host, port) => {
      const span = await oneCall(options({ provider, baseUrl }));
      expect(span.attributes['gen_ai.provider.name']).toBe(name);
      expect(span.attributes['server.address']).toBe(host);
      expect(span.attributes['server.port']).toBe(port);
    },
  );

  it('REQ-377: a routed call reports the route it asked for as the model, never its key', async () => {
    const span = await oneCall(options({ provider: 'prism' }), {
      ...request,
      route: { name: 'support-fast', version: 3, apiKey: 'prk_throwaway_route_key' },
    });
    expect(span.attributes['gen_ai.request.model']).toBe('support-fast');
    expect(JSON.stringify(span.attributes)).not.toContain('prk_throwaway');
  });

  it('REQ-377: a recorded replay names no server, since it calls none', async () => {
    const span = await oneCall(options({ provider: 'recorded' }));
    expect(span.attributes['gen_ai.provider.name']).toBe('relay.recorded');
    expect(span.attributes['server.address']).toBeUndefined();
  });

  it('REQ-377: a call with no output schema or phase leaves those attributes off', async () => {
    const plain: AiRequest = {
      model: request.model,
      messages: request.messages,
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      deadlineMs: request.deadlineMs,
    };
    const span = await oneCall(options(), plain);
    expect(span.attributes['gen_ai.output.type']).toBeUndefined();
    expect(span.attributes['relay.ai.call_phase']).toBeUndefined();
  });

  it('REQ-377: with capture off no prompt or answer text reaches the span', async () => {
    const span = await oneCall(options());
    const attrs = JSON.stringify(span.attributes);
    expect(attrs).not.toContain('example.com');
    expect(attrs).not.toContain('Classify');
    expect(attrs).not.toContain('refund_request');
    expect(span.attributes['gen_ai.input.messages']).toBeUndefined();
    expect(span.attributes['gen_ai.output.messages']).toBeUndefined();
  });

  it('REQ-377: with capture on the span holds the messages in the GenAI JSON shapes', async () => {
    const span = await oneCall(options({ captureContent: true }));
    expect(JSON.parse(String(span.attributes['gen_ai.system_instructions']))).toEqual([
      { type: 'text', content: 'Classify the ticket.' },
    ]);
    expect(JSON.parse(String(span.attributes['gen_ai.input.messages']))).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'customer@example.com wants a refund' }] },
    ]);
    expect(JSON.parse(String(span.attributes['gen_ai.output.messages']))).toEqual([
      { role: 'assistant', parts: [{ type: 'text', content: ANSWER }], finish_reason: 'stop' },
    ]);
  });

  it('REQ-377: captured text is cut per message, by code point', async () => {
    const long = '😀'.repeat(CAPTURED_TEXT_CHARS + 5);
    const span = await oneCall(options({ captureContent: true }), {
      ...request,
      messages: [{ role: 'user', content: long }],
    });
    const [message] = textsOf(JSON.parse(String(span.attributes['gen_ai.input.messages'])));
    expect(Array.from(message ?? '')).toHaveLength(CAPTURED_TEXT_CHARS + '…[cut]'.length);
    expect(message?.endsWith('😀…[cut]')).toBe(true);
    expect(span.attributes['gen_ai.system_instructions']).toBeUndefined();
  });

  it('REQ-377: system instructions and the answer are cut the same way', async () => {
    const long = 'x'.repeat(CAPTURED_TEXT_CHARS + 1);
    const echo: AiProvider = {
      complete: () =>
        Promise.resolve({
          text: long,
          usage: { prompt: 1, completion: 1 },
          model: 'm',
          finishReason: 'length',
        }),
    };
    await tracedAiProvider(echo, options({ captureContent: true })).complete(
      { ...request, messages: [{ role: 'system', content: long }] },
      new AbortController().signal,
    );
    const span = collected.spans.find((s) => s.name === 'ai.complete');
    const cut = `${'x'.repeat(CAPTURED_TEXT_CHARS)}…[cut]`;
    expect(JSON.parse(String(span?.attributes['gen_ai.system_instructions']))).toEqual([
      { type: 'text', content: cut },
    ]);
    expect(textsOf(JSON.parse(String(span?.attributes['gen_ai.output.messages'])))).toEqual([cut]);
    expect(span?.attributes['gen_ai.response.finish_reasons']).toEqual(['length']);
  });

  it('REQ-377: a failed call keeps its request attributes and the error class, never the prompt', async () => {
    const failing: AiProvider = {
      complete: () => Promise.reject(new TypeError('customer@example.com')),
    };
    await expect(
      tracedAiProvider(failing, options({ captureContent: false })).complete(
        request,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    const span = collected.spans.find((s) => s.name === 'ai.complete');
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['gen_ai.request.model']).toBe('gpt-test-2026-01-01');
    expect(span?.attributes['error.type']).toBe('TypeError');
    expect(JSON.stringify(span?.attributes)).not.toContain('example.com');
  });
});

/** The text of each part of each captured message. */
function textsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((m: unknown) => {
    if (typeof m !== 'object' || m === null || !('parts' in m) || !Array.isArray(m.parts))
      return [];
    return m.parts.flatMap((p: unknown) =>
      typeof p === 'object' && p !== null && 'content' in p && typeof p.content === 'string'
        ? [p.content]
        : [],
    );
  });
}
