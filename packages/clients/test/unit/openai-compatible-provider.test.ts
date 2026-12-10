import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { aiMessages, type AiRequest } from '@relay/engine';
import { MockAgent } from 'undici';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEADLINE_HEADER,
  OpenAiCompatibleProvider,
  strictCompatible,
  type OpenAiCompatibleConfig,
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
let agent: MockAgent | undefined;

function provider(baseUrl = 'http://llm.test/v1/', extra: Partial<OpenAiCompatibleConfig> = {}) {
  agent = new MockAgent();
  agent.disableNetConnect();
  return {
    pool: agent.get('http://llm.test'),
    ai: new OpenAiCompatibleProvider({
      baseUrl,
      apiKey: 'test-key-placeholder',
      maxResponseBytes: 64 * 1024,
      dispatcher: agent,
      ...extra,
    }),
  };
}

/** Sends one request and returns the raw body text the provider put on the wire. */
async function wireBody(
  ai: OpenAiCompatibleProvider,
  pool: ReturnType<MockAgent['get']>,
  req: AiRequest,
) {
  let raw = '';
  pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
    raw = typeof opts.body === 'string' ? opts.body : '';
    return { statusCode: 200, data: completion, responseOptions: json };
  });
  await ai.complete(req, signal);
  return raw;
}

const SeedFile = z.object({
  workflows: z.array(
    z.object({
      id: z.string(),
      nodes: z.array(
        z.object({
          type: z.string(),
          params: z.object({ output_schema: z.record(z.string(), z.unknown()).optional() }),
        }),
      ),
    }),
  ),
});

// The pack's triage node schema, as the graded suite runs it.
function triageSchema(): Record<string, unknown> {
  const seeds = SeedFile.parse(
    JSON.parse(
      readFileSync(new URL('../../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
    ),
  );
  const schema = seeds.workflows
    .find((w) => w.id === 'wf_support_triage')
    ?.nodes.find((n) => n.type === 'ai')?.params.output_schema;
  if (schema === undefined) throw new Error('wf_support_triage has no ai node');
  return schema;
}

const bodyOf = (raw: string): Record<string, unknown> =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(raw));

afterEach(async () => {
  // A pure-function test opens no agent.
  await agent?.close();
  agent = undefined;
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

describe('OpenAiCompatibleProvider structured output (REQ-428)', () => {
  const schema = triageSchema();
  const triage: AiRequest = {
    model: 'mock-llm',
    messages: aiMessages('Classify: my order arrived broken', schema),
    temperature: 0,
    maxTokens: 1024,
    deadlineMs: 15_000,
    outputSchema: schema,
  };

  it('REQ-428: with structured output off, the triage request body is byte for byte the v1 body', async () => {
    const { pool, ai } = provider();
    const raw = await wireBody(ai, pool, triage);
    expect(Object.keys(bodyOf(raw))).toEqual(['model', 'messages', 'temperature', 'max_tokens']);
    // Recorded from the v1 provider on the pack's triage schema; any change to the graded body moves it.
    expect(createHash('sha256').update(raw).digest('hex')).toBe(
      '0dab13f952bfde58633da597caecd436edf68bb9e0250015fc50b0097f8e6a3f',
    );
    const off = provider(undefined, { structuredOutput: false });
    expect(await wireBody(off.ai, off.pool, triage)).toBe(raw);
  });

  it('REQ-428: with structured output on, the schema goes out as response_format json_schema, strict when it can be', async () => {
    // The triage schema without maxLength, which strict mode doesn't document.
    const strictable = {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['refund_request', 'complaint', 'question'] },
        priority: { type: 'string', enum: ['low', 'medium', 'high'] },
        summary: { type: 'string' },
      },
      required: ['category', 'priority', 'summary'],
      additionalProperties: false,
    };
    const { pool, ai } = provider(undefined, { structuredOutput: true });
    const body = bodyOf(await wireBody(ai, pool, { ...triage, outputSchema: strictable }));
    expect(body).toEqual({
      model: 'mock-llm',
      messages: triage.messages,
      temperature: 0,
      max_tokens: 1024,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'relay_output', schema: strictable, strict: true },
      },
    });
  });

  it('REQ-428: a schema strict mode would refuse is sent with strict false, not rewritten', async () => {
    const loose = {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' } } } },
      },
      required: ['tags'],
      additionalProperties: false,
    };
    const { pool, ai } = provider(undefined, { structuredOutput: true });
    const body = bodyOf(await wireBody(ai, pool, { ...triage, outputSchema: loose }));
    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: { name: 'relay_output', schema: loose, strict: false },
    });
  });

  it('REQ-428: a request without a schema keeps the plain body even with structured output on', async () => {
    const { pool, ai } = provider(undefined, { structuredOutput: true });
    const plain: AiRequest = {
      model: triage.model,
      messages: triage.messages,
      temperature: triage.temperature,
      maxTokens: triage.maxTokens,
      deadlineMs: triage.deadlineMs,
    };
    const body = bodyOf(await wireBody(ai, pool, plain));
    expect(Object.keys(body)).toEqual(['model', 'messages', 'temperature', 'max_tokens']);
  });

  it('REQ-428: strict is decided fail-closed: object root, documented keywords, every object closed and fully required', () => {
    const closed = (props: Record<string, unknown>) => ({
      type: 'object',
      properties: props,
      required: Object.keys(props),
      additionalProperties: false,
    });
    const str = { type: 'string' };
    expect(strictCompatible(closed({ a: str, b: { type: ['string', 'null'] } }))).toBe(true);
    expect(strictCompatible(closed({ a: { type: 'array', items: closed({ b: str }) } }))).toBe(
      true,
    );
    expect(
      strictCompatible(closed({ a: { anyOf: [{ type: 'null' }, closed({ b: { enum: [1] } })] } })),
    ).toBe(true);
    expect(
      strictCompatible({
        ...closed({ a: { $ref: '#/$defs/x' } }),
        $defs: { x: closed({ y: str }) },
      }),
    ).toBe(true);
    // The pack's triage schema has maxLength, so it goes out non-strict.
    expect(strictCompatible(schema)).toBe(false);
    for (const bad of [
      { type: 'string', enum: ['a'] },
      { anyOf: [closed({ a: str })] },
      { ...closed({ a: str }), required: [] },
      { type: 'object', properties: {} },
      closed({ a: {} }),
      closed({ a: true }),
      closed({ a: { type: ['object', 'null'] } }),
      closed({ a: { oneOf: [closed({ b: str })] } }),
      closed({ a: { allOf: [str] } }),
      closed({ a: { type: 'string', maxLength: 3 } }),
      closed({ a: { type: 'string', format: 'uri' } }),
      closed({ a: { type: 'string', pattern: '^(?=a).*' } }),
      closed({ a: { anyOf: [{ type: 'null' }, { type: 'object', properties: {} }] } }),
      { ...closed({ a: { $ref: '#/$defs/x' } }), $defs: { x: { type: 'object' } } },
    ])
      expect(strictCompatible(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe('OpenAiCompatibleProvider on OpenRouter (REQ-288)', () => {
  const routing = {
    only: ['openai'],
    allow_fallbacks: false,
    require_parameters: true,
    data_collection: 'deny',
  } as const;

  it('REQ-288: routing, reasoning effort and seed go in the body only when configured', async () => {
    const { pool, ai } = provider(undefined, {
      routing,
      reasoningEffort: 'none',
      seed: 7,
    });
    const body = bodyOf(await wireBody(ai, pool, request));
    expect(body).toEqual({
      model: 'alpha-small',
      messages: request.messages,
      temperature: 0,
      max_completion_tokens: 1024,
      provider: routing,
      reasoning_effort: 'none',
      seed: 7,
    });
    const plain = provider();
    expect(Object.keys(bodyOf(await wireBody(plain.ai, plain.pool, request)))).toEqual([
      'model',
      'messages',
      'temperature',
      'max_tokens',
    ]);
  });

  // OpenAI answers 400 to max_tokens on its reasoning models; OpenRouter takes either field.
  it.each(['none', 'high'] as const)(
    'REQ-288: with reasoning effort %s the limit goes as max_completion_tokens, never max_tokens',
    async (effort) => {
      const { pool, ai } = provider(undefined, { reasoningEffort: effort });
      const body = bodyOf(await wireBody(ai, pool, request));
      expect(body['max_completion_tokens']).toBe(1024);
      expect(body).not.toHaveProperty('max_tokens');
    },
  );

  it('REQ-288: without a reasoning effort the body keeps max_tokens', async () => {
    const { pool, ai } = provider();
    const body = bodyOf(await wireBody(ai, pool, request));
    expect(body['max_tokens']).toBe(1024);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('REQ-288: an error body on HTTP 200 is upstream_http classed by its code, not an invalid reply', async () => {
    const { pool, ai } = provider();
    const cases = [
      { code: 502, cls: 'transient', status: 502 },
      { code: 429, cls: 'transient', status: 429 },
      { code: 400, cls: 'permanent', status: 400 },
      { code: 'server_error', cls: 'transient', status: undefined },
    ] as const;
    for (const c of cases) {
      pool
        .intercept({ path: '/v1/chat/completions', method: 'POST' })
        .reply(200, { error: { code: c.code, message: 'Provider returned error' } }, json);
    }
    for (const c of cases) {
      const err: unknown = await ai.complete(request, signal).catch((e: unknown) => e);
      expect(String(err)).toContain('Provider returned error');
      expect(err).toMatchObject({ code: 'upstream_http', class: c.cls });
      expect(err).toHaveProperty('status', c.status);
    }
  });

  it('REQ-288: an error on HTTP 200 in an odd shape is still upstream_http, classed by its code', async () => {
    const { pool, ai } = provider();
    const bodies = [
      { error: { code: 400, message: { detail: 'not text' } } },
      { error: { code: 502 } },
      { error: { code: { nested: true }, message: 'x'.repeat(500) } },
    ];
    for (const body of bodies) {
      pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, body, json);
    }
    const errs: unknown[] = [];
    for (let i = 0; i < bodies.length; i += 1) {
      errs.push(await ai.complete(request, signal).catch((e: unknown) => e));
    }
    expect(errs[0]).toMatchObject({ code: 'upstream_http', class: 'permanent', status: 400 });
    expect(errs[1]).toMatchObject({ code: 'upstream_http', class: 'transient', status: 502 });
    expect(errs[2]).toMatchObject({ code: 'upstream_http', class: 'transient' });
    expect(String(errs[2])).toMatch(/\(no code\): x{200}$/);
  });

  it('REQ-288: the upstream provider and usage.cost are copied to the call meta', async () => {
    const { pool, ai } = provider();
    pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(
      200,
      {
        ...completion,
        provider: 'OpenAI',
        usage: { ...completion.usage, cost: 0.000_042_5 },
      },
      json,
    );
    const reply = await ai.complete(request, signal);
    expect(reply.meta).toEqual({ upstream_provider: 'OpenAI', usage_cost_usd: '0.0000425' });
  });

  it('REQ-288: a valid completion that also carries an error key is still a reply', async () => {
    const { pool, ai } = provider();
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, { ...completion, error: { code: 502, message: 'stale' } }, json);
    expect((await ai.complete(request, signal)).text).toBe('{"ok":true}');
  });

  it('REQ-288: odd provider or cost values are left out of meta, and a tiny cost stays a plain decimal', async () => {
    const { pool, ai } = provider();
    const bodies = [
      { ...completion, provider: 42, usage: { ...completion.usage, cost: -1 } },
      { ...completion, provider: '', usage: { ...completion.usage, cost: '0.1' } },
      { ...completion, usage: { ...completion.usage, cost: 5e-7 } },
    ];
    for (const body of bodies) {
      pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, body, json);
    }
    expect((await ai.complete(request, signal)).meta).toBeUndefined();
    expect((await ai.complete(request, signal)).meta).toBeUndefined();
    expect((await ai.complete(request, signal)).meta).toEqual({ usage_cost_usd: '0.0000005' });
  });
});

describe('OpenAiCompatibleProvider step link (REQ-419)', () => {
  const linked: AiRequest = { ...request, stepKey: 'run_7:3', traceId: 'trace-7' };

  async function headersOf(ai: OpenAiCompatibleProvider, pool: ReturnType<MockAgent['get']>) {
    let seen: Record<string, string> = {};
    let raw = '';
    pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
      seen = Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      raw = typeof opts.body === 'string' ? opts.body : '';
      return { statusCode: 200, data: completion, responseOptions: json };
    });
    await ai.complete(linked, signal);
    return { headers: seen, raw };
  }

  it('REQ-419: with step headers on, the step key goes out as Idempotency-Key and the trace id as X-Relay-Trace-Id', async () => {
    const { pool, ai } = provider(undefined, { stepHeaders: true });
    const { headers, raw } = await headersOf(ai, pool);
    expect(headers['idempotency-key']).toBe('run_7:3');
    expect(headers['x-relay-trace-id']).toBe('trace-7');
    // The key and trace are headers only; the body keeps its four v1 fields.
    expect(Object.keys(bodyOf(raw))).toEqual(['model', 'messages', 'temperature', 'max_tokens']);
  });

  it('REQ-419: with step headers off, which graded forces, neither header is sent', async () => {
    for (const flag of [undefined, false]) {
      const off = provider(undefined, flag === undefined ? {} : { stepHeaders: flag });
      const { headers, raw } = await headersOf(off.ai, off.pool);
      expect(headers['idempotency-key']).toBeUndefined();
      expect(headers['x-relay-trace-id']).toBeUndefined();
      // The whole request is v1's, not just these two headers.
      expect(
        Object.keys(headers)
          .filter((k) => !['host', 'content-length'].includes(k))
          .sort(),
      ).toEqual(['accept', 'authorization', 'content-type', DEADLINE_HEADER].sort());
      expect(Object.keys(bodyOf(raw))).toEqual(['model', 'messages', 'temperature', 'max_tokens']);
      await agent?.close();
      agent = undefined;
    }
  });

  it('REQ-570: the call phase goes out as X-Relay-Call-Phase beside the key, and never without one', async () => {
    const { pool, ai } = provider(undefined, { stepHeaders: true });
    const seen: Record<string, string>[] = [];
    for (let i = 0; i < 3; i += 1) {
      pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
        seen.push(
          Object.fromEntries(
            Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
          ),
        );
        return { statusCode: 200, data: completion, responseOptions: json };
      });
    }
    await ai.complete({ ...linked, callPhase: 'first' }, signal);
    await ai.complete({ ...linked, callPhase: 'repair' }, signal);
    await ai.complete({ ...request, callPhase: 'repair' }, signal);
    expect(seen.map((h) => h['x-relay-call-phase'])).toEqual(['first', 'repair', undefined]);
    expect(seen.map((h) => h['idempotency-key'])).toEqual(['run_7:3', 'run_7:3', undefined]);
  });

  it('REQ-422: x-prism-cache: allow goes out on a cacheable first call to a gateway only, never a repair', async () => {
    const sent = async (
      config: { stepHeaders?: boolean },
      phase: 'first' | 'repair',
      over: Partial<AiRequest> = {},
      scoped = true,
    ) => {
      const { pool, ai } = provider(undefined, config);
      let seen: Record<string, string> = {};
      pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
        seen = Object.fromEntries(
          Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
        );
        return { statusCode: 200, data: completion, responseOptions: json };
      });
      await ai.complete(
        {
          ...linked,
          callPhase: phase,
          cacheAllowed: true,
          ...(scoped ? { cacheScope: 'ws_a' } : {}),
          ...over,
        },
        signal,
      );
      return [seen['x-prism-cache'], seen['x-prism-cache-scope']];
    };
    expect(await sent({ stepHeaders: true }, 'first')).toEqual(['allow', 'ws_a']);
    expect(await sent({ stepHeaders: true }, 'repair')).toEqual([undefined, undefined]);
    expect(await sent({}, 'first')).toEqual([undefined, undefined]);
    // No scope: never asked.
    expect(await sent({ stepHeaders: true }, 'first', {}, false)).toEqual([undefined, undefined]);
  });

  it('REQ-422: a routed first call asks the cache too, and a routed repair never does', async () => {
    const routed = { route: { name: 'smart', apiKey: 'prk_x' } };
    const sent = async (phase: 'first' | 'repair') => {
      const { pool, ai } = provider(undefined, { stepHeaders: true });
      let seen: Record<string, string> = {};
      pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
        seen = Object.fromEntries(
          Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
        );
        return { statusCode: 200, data: completion, responseOptions: json };
      });
      await ai.complete(
        { ...linked, ...routed, callPhase: phase, cacheAllowed: true, cacheScope: 'ws_a' },
        signal,
      );
      return seen['x-prism-cache'];
    };
    expect(await sent('first')).toBe('allow');
    expect(await sent('repair')).toBeUndefined();
  });

  it('REQ-570: with step headers off the phase is never sent', async () => {
    const { pool, ai } = provider(undefined, {});
    let seen: Record<string, string> = {};
    pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
      seen = Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      return { statusCode: 200, data: completion, responseOptions: json };
    });
    await ai.complete({ ...linked, callPhase: 'first' }, signal);
    expect(seen['x-relay-call-phase']).toBeUndefined();
  });

  it('REQ-419: a request without a trace id sends the key alone', async () => {
    const { pool, ai } = provider(undefined, { stepHeaders: true });
    let seen: Record<string, string> = {};
    pool.intercept({ path: '/v1/chat/completions', method: 'POST' }).reply((opts) => {
      seen = Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      return { statusCode: 200, data: completion, responseOptions: json };
    });
    await ai.complete({ ...request, stepKey: 'run_7:4' }, signal);
    expect(seen['idempotency-key']).toBe('run_7:4');
    expect(seen['x-relay-trace-id']).toBeUndefined();
  });

  it('REQ-416: a routed call sends the route name as model, the run key as bearer and the pinned version', async () => {
    const { pool, ai } = provider();
    const seen: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((opts) => {
        seen.push({
          headers: Object.fromEntries(
            Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
          ),
          body: bodyOf(typeof opts.body === 'string' ? opts.body : ''),
        });
        return {
          statusCode: 200,
          data: completion,
          responseOptions: { headers: { ...json.headers, 'x-prism-route-version': '3' } },
        };
      })
      .times(2);
    const first = await ai.complete(
      { ...request, route: { name: 'smart', apiKey: 'prk_run_placeholder' } },
      signal,
    );
    await ai.complete(
      { ...request, route: { name: 'smart', apiKey: 'prk_run_placeholder', version: 3 } },
      signal,
    );
    expect(seen.map((s) => s.body['model'])).toEqual(['smart', 'smart']);
    expect(seen.map((s) => s.headers['authorization'])).toEqual([
      'Bearer prk_run_placeholder',
      'Bearer prk_run_placeholder',
    ]);
    // No pin yet on the first call; the second sends the version the first got back.
    expect(seen.map((s) => s.headers['x-prism-route-version'])).toEqual([undefined, '3']);
    expect(first.meta).toMatchObject({ 'x-prism-route-version': '3' });
  });
});
