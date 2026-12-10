import { classifyHttpStatus, EMBEDDING_DIMS, UpstreamError, type Embedder } from '@relay/engine';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import { exchange } from '../http/exchange.js';

/**
 * Texts per request: 16 chunks of up to 3,200 characters stay under OpenAI's 300,000 tokens per
 * call even where a character is several tokens.
 */
export const EMBED_BATCH = 16;

export interface OpenAiEmbedderConfig {
  /** EMBEDDINGS_BASE_URL, up to and including `/v1`. */
  readonly baseUrl: string;
  /** EMBEDDINGS_API_KEY; sent only as the bearer token, never logged or put in an error. */
  readonly apiKey: string;
  /** EMBEDDINGS_MODEL. */
  readonly model: string;
  /**
   * EMBEDDINGS_SEND_DIMENSIONS: ask for 1536 with `dimensions`. Models that can shorten
   * (text-embedding-3) need it; older ones that are already 1536 refuse it.
   */
  readonly sendDimensions: boolean;
  /** Each request's own timeout. */
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly dispatcher?: Dispatcher;
}

const answerSchema = z.object({
  data: z.array(z.object({ index: z.number().int().min(0), embedding: z.array(z.number()) })),
});
const usageSchema = z.object({
  usage: z.object({ prompt_tokens: z.number().int().min(0).max(2_147_483_647) }),
});

/** The tokens a request was charged; a provider that doesn't say is counted at 4 characters a token. */
function promptTokensOf(body: unknown, texts: readonly string[]): number {
  const parsed = usageSchema.safeParse(body);
  if (parsed.success) return parsed.data.usage.prompt_tokens;
  return Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 4);
}
const errorBodySchema = z.object({ error: z.object({ message: z.string() }) });

const message = (body: unknown): string => {
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success ? `: ${parsed.data.error.message.slice(0, 200)}` : '';
};

/** `/v1/embeddings` on any OpenAI-compatible provider (REQ-475). */
export function createOpenAiEmbedder(config: OpenAiEmbedderConfig): Embedder {
  const url = `${config.baseUrl.replace(/\/+$/, '')}/embeddings`;

  async function batch(
    texts: readonly string[],
    signal: AbortSignal,
    onUsage: ((promptTokens: number) => void) | undefined,
  ): Promise<number[][]> {
    const res = await exchange(
      {
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${config.apiKey}` },
        json: {
          model: config.model,
          input: texts,
          encoding_format: 'float',
          ...(config.sendDimensions ? { dimensions: EMBEDDING_DIMS } : {}),
        },
      },
      {
        timeoutMs: config.timeoutMs,
        maxResponseBytes: config.maxResponseBytes,
        signal,
        dispatcher: config.dispatcher,
      },
    );
    if (res.status < 200 || res.status > 299)
      throw new UpstreamError(
        'upstream_http',
        classifyHttpStatus(res.status),
        `embeddings provider answered ${String(res.status)}${message(res.body)}`,
        { status: res.status },
      );
    if (res.tooLarge) {
      // A 2xx was charged, but its body is dropped unread, so its usage is counted as a silent
      // provider's is (REQ-754).
      onUsage?.(promptTokensOf(null, texts));
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `embeddings reply is over ${String(config.maxResponseBytes)} bytes`,
        { status: res.status },
      );
    }
    // An answer is charged whether or not its vectors are usable.
    onUsage?.(promptTokensOf(res.body, texts));
    const parsed = answerSchema.safeParse(res.body);
    const vectors: (number[] | undefined)[] = new Array<number[] | undefined>(texts.length);
    if (parsed.success)
      for (const d of parsed.data.data)
        if (d.index < texts.length && d.embedding.length === EMBEDDING_DIMS)
          vectors[d.index] = d.embedding;
    const complete = vectors.filter((v): v is number[] => v !== undefined);
    // Anything short of one 1536-long vector per text, each in its place, is refused whole.
    if (complete.length !== texts.length)
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        `embeddings provider did not send one ${String(EMBEDDING_DIMS)}-dimension vector per text`,
        { status: res.status },
      );
    return complete;
  }

  return {
    model: config.model,
    async embed(texts, signal, onUsage) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH)
        out.push(...(await batch(texts.slice(i, i + EMBED_BATCH), signal, onUsage)));
      return out;
    },
  };
}
