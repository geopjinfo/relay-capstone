import type { AiRequest } from '@relay/engine';
import { MockAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEADLINE_HEADER,
  OpenAiCompatibleProvider,
} from '../../src/ai/openai-compatible-provider.js';

const signal = new AbortController().signal;
const json = { headers: { 'content-type': 'application/json' } };
const request: AiRequest = {
  model: 'alpha-small',
  messages: [
    { role: 'system', content: 'JSON only' },
    { role: 'user', content: 'Classify: broken' },
  ],
  temperature: 0,
  maxTokens: 1024,
  deadlineMs: 15_000,
};
const completion = {
  id: 'cmpl_1',
  model: 'alpha-small-2026-01',
  choices: [
    { index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 },
};
let agent: MockAgent;

function provider(baseUrl = 'http://llm.test/v1/') {
  agent = new MockAgent();
  agent.disableNetConnect();
  return {
    pool: agent.get('http://llm.test'),
    ai: new OpenAiCompatibleProvider({
      baseUrl,
      apiKey: 'test-key-placeholder',
      maxResponseBytes: 64 * 1024,
      dispatcher: agent,
    }),
  };
}

afterEach(async () => {
  await agent.close();
});

describe('OpenAiCompatibleProvider', () => {
  it('REQ-064: posts the chat request with the bearer key, max_tokens and the deadline header', async () => {
    const { pool, ai } = provider();
    let seen: { headers: Record<string, string>; body: unknown } | undefined;
    pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
      const headers = Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      seen = { headers, body: JSON.parse(typeof opts.body === 'string' ? opts.body : '') };
      return { statusCode: 200, data: completion, responseOptions: json };
    });
    await ai.complete(request, signal);
    expect(seen?.body).toEqual({
      model: 'alpha-small',
      messages: request.messages,
      temperature: 0,
      max_tokens: 1024,
    });
    expect(seen?.headers['authorization']).toBe('Bearer test-key-placeholder');
    expect(DEADLINE_HEADER).toBe('x-prism-timeout-ms');
    // The deadline minus the 250 ms margin (D-086).
    expect(seen?.headers[DEADLINE_HEADER]).toBe('14750');
  });

  it('REQ-064: returns text, usage, the returned model, finish_reason and x-prism-* headers', async () => {
    const { pool, ai } = provider();
    pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(
      200,
      { ...completion, choices: [{ ...completion.choices[0], finish_reason: 'length' }] },
      {
        headers: { ...json.headers, 'x-prism-target': 'alpha-small', 'x-other': 'skip' },
      },
    );
    expect(await ai.complete(request, signal)).toEqual({
      text: '{"ok":true}',
      usage: { prompt: 42, completion: 7 },
      model: 'alpha-small-2026-01',
      finishReason: 'length',
      meta: { 'x-prism-target': 'alpha-small' },
    });
  });

  it.each([
    [401, 'permanent'],
    [404, 'permanent'],
    [400, 'permanent'],
    [429, 'transient'],
    [500, 'transient'],
    [503, 'transient'],
  ] as const)(
    'REQ-064: a %i from the provider is upstream_http, %s',
    async (status, errorClass) => {
      const { pool, ai } = provider();
      pool
        .intercept({ path: '/v1/chat/completions', method: 'POST' })
        .reply(
          status,
          { error: { message: 'Invalid API key', type: 'authentication_error' } },
          json,
        );
      const err = await ai.complete(request, signal).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'upstream_http', class: errorClass, status });
      expect(String(err)).toContain('Invalid API key');
      expect(String(err)).not.toContain('test-key-placeholder');
    },
  );

  it('REQ-064: a completion missing usage or choices is upstream_invalid_response, permanent', async () => {
    const { pool, ai } = provider();
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, { ...completion, usage: undefined }, json);
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, { ...completion, choices: [] }, json);
    for (let i = 0; i < 2; i++) {
      await expect(ai.complete(request, signal)).rejects.toMatchObject({
        code: 'upstream_invalid_response',
        class: 'permanent',
      });
    }
  });

  it('REQ-064: a null content is an empty reply and a null finish_reason shows as unknown', async () => {
    const { pool, ai } = provider();
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(
        200,
        { ...completion, choices: [{ message: { content: null }, finish_reason: null }] },
        json,
      );
    expect(await ai.complete(request, signal)).toMatchObject({ text: '', finishReason: 'unknown' });
  });

  it('REQ-076: a completion over the cap is response_too_large, permanent', async () => {
    const { pool, ai } = provider();
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, { ...completion, pad: 'x'.repeat(70 * 1024) }, json);
    await expect(ai.complete(request, signal)).rejects.toMatchObject({
      code: 'response_too_large',
      class: 'permanent',
      status: 200,
    });
  });

  it('REQ-064: the call times out at its deadline as upstream_timeout, transient', async () => {
    const { pool, ai } = provider();
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, completion, json)
      .delay(300);
    await expect(ai.complete({ ...request, deadlineMs: 50 }, signal)).rejects.toMatchObject({
      code: 'upstream_timeout',
      class: 'transient',
    });
  });
});
