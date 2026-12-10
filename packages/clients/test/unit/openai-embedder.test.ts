import { EMBEDDING_DIMS, UpstreamError } from '@relay/engine';
import { MockAgent } from 'undici';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOpenAiEmbedder,
  EMBED_BATCH,
  type OpenAiEmbedderConfig,
} from '../../src/ai/openai-embedder.js';

const signal = new AbortController().signal;
const json = { headers: { 'content-type': 'application/json' } };
let agent: MockAgent | undefined;
const bodyOf = (b: unknown): unknown => JSON.parse(typeof b === 'string' ? b : '');

function embedder(extra: Partial<OpenAiEmbedderConfig> = {}) {
  agent = new MockAgent();
  agent.disableNetConnect();
  return {
    pool: agent.get('http://embed.test'),
    e: createOpenAiEmbedder({
      baseUrl: 'http://embed.test/v1/',
      apiKey: 'test-key-placeholder',
      model: 'text-embedding-3-small',
      sendDimensions: true,
      timeoutMs: 5_000,
      maxResponseBytes: 8 * 1024 * 1024,
      dispatcher: agent,
      ...extra,
    }),
  };
}

const vec = (x: number) => new Array<number>(EMBEDDING_DIMS).fill(x);
const answer = (n: number, reversed = false) => ({
  object: 'list',
  data: Array.from({ length: n }, (_, i) => {
    const index = reversed ? n - 1 - i : i;
    return { object: 'embedding', index, embedding: vec(index + 1) };
  }),
  model: 'text-embedding-3-small',
  usage: { prompt_tokens: 3, total_tokens: 3 },
});

afterEach(async () => {
  await agent?.close();
});

describe('OpenAI-compatible embedder', () => {
  it('REQ-475: posts the texts with the model, float encoding and 1536 dimensions, and returns vectors in input order', async () => {
    const { pool, e } = embedder();
    let sent: unknown;
    let auth: unknown;
    pool.intercept({ path: '/v1/embeddings', method: 'POST' }).reply((opts) => {
      sent = bodyOf(opts.body);
      auth = new Map(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      ).get('authorization');
      return { statusCode: 200, data: answer(2, true), responseOptions: json };
    });
    const out = await e.embed(['a', 'b'], signal);
    expect(sent).toEqual({
      model: 'text-embedding-3-small',
      input: ['a', 'b'],
      encoding_format: 'float',
      dimensions: 1536,
    });
    expect(auth).toBe('Bearer test-key-placeholder');
    expect(out.map((v) => v[0])).toEqual([1, 2]);
    expect(e.model).toBe('text-embedding-3-small');
  });

  it('REQ-475: leaves dimensions out when told to, and batches EMBED_BATCH (16) texts per request', async () => {
    const { pool, e } = embedder({ sendDimensions: false });
    const sizes: number[] = [];
    pool
      .intercept({ path: '/v1/embeddings', method: 'POST' })
      .reply((opts) => {
        const body = z
          .object({ input: z.array(z.string()), dimensions: z.number().optional() })
          .parse(bodyOf(opts.body));
        expect(body.dimensions).toBeUndefined();
        sizes.push(body.input.length);
        return { statusCode: 200, data: answer(body.input.length), responseOptions: json };
      })
      .times(2);
    const out = await e.embed(
      Array.from({ length: EMBED_BATCH + 6 }, (_, i) => `t${String(i)}`),
      signal,
    );
    expect(sizes).toEqual([EMBED_BATCH, 6]);
    expect(out).toHaveLength(EMBED_BATCH + 6);
  });

  it('REQ-475: a 429 is transient, a 401 permanent, and the provider message is kept without the key', async () => {
    const { pool, e } = embedder();
    pool
      .intercept({ path: '/v1/embeddings', method: 'POST' })
      .reply(429, { error: { message: 'slow down' } }, json);
    const err = await e.embed(['a'], signal).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ code: 'upstream_http', class: 'transient', status: 429 });
    expect(String(err)).toMatch(/429: slow down/);
    pool
      .intercept({ path: '/v1/embeddings', method: 'POST' })
      .reply(401, { error: { message: 'bad key' } }, json);
    await expect(e.embed(['a'], signal)).rejects.toMatchObject({ class: 'permanent', status: 401 });
    pool.intercept({ path: '/v1/embeddings', method: 'POST' }).reply(500, 'oops');
    const plain = await e.embed(['a'], signal).catch((x: unknown) => x);
    expect(String(plain)).not.toMatch(/test-key-placeholder/);
  });

  it('REQ-475: a missing vector, a wrong size or a reply that is not the answer shape is refused whole', async () => {
    const { pool, e } = embedder();
    const short = answer(2);
    short.data[1] = { object: 'embedding', index: 1, embedding: [1, 2, 3] };
    for (const body of [answer(1), short, { nope: true }]) {
      pool.intercept({ path: '/v1/embeddings', method: 'POST' }).reply(200, body, json);
      await expect(e.embed(['a', 'b'], signal)).rejects.toMatchObject({
        code: 'upstream_invalid_response',
        class: 'permanent',
      });
    }
  });

  it('REQ-475: a reply past the size limit is refused', async () => {
    const { pool, e } = embedder({ maxResponseBytes: 1024 });
    pool.intercept({ path: '/v1/embeddings', method: 'POST' }).reply(200, answer(1), json);
    await expect(e.embed(['a'], signal)).rejects.toMatchObject({ code: 'response_too_large' });
  });

  it("REQ-754: reports each answered request's charged tokens, counting 4 characters a token when the provider says nothing", async () => {
    const { pool, e } = embedder();
    const silent: Record<string, unknown> = { ...answer(1) };
    delete silent['usage'];
    pool
      .intercept({ path: '/v1/embeddings', method: 'POST' })
      .reply(200, answer(EMBED_BATCH), json);
    pool.intercept({ path: '/v1/embeddings', method: 'POST' }).reply(200, silent, json);
    const seen: number[] = [];
    const texts = [...Array.from({ length: EMBED_BATCH }, () => 'x'), 'abcdefghijklmnopq'];
    await e.embed(texts, signal, (tokens) => seen.push(tokens));
    // The first batch as the provider charged it (3); the second, unsaid, as ceil(17 / 4).
    expect(seen).toEqual([3, 5]);
  });

  it('REQ-754: a 2xx reply past the size limit was charged, so its tokens are still reported before it is refused', async () => {
    const { pool, e } = embedder({ maxResponseBytes: 1024 });
    pool.intercept({ path: '/v1/embeddings', method: 'POST' }).reply(200, answer(1), json);
    const seen: number[] = [];
    await expect(e.embed(['abcdefghi'], signal, (t) => seen.push(t))).rejects.toMatchObject({
      code: 'response_too_large',
    });
    // Its body is never read, so it counts as ceil(9 / 4).
    expect(seen).toEqual([3]);
  });
});
