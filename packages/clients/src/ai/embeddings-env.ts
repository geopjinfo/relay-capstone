import { createMockEmbedder, type Embedder } from '@relay/engine';
import { z } from 'zod';
import { createOpenAiEmbedder } from './openai-embedder.js';

const raw = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

// Vectors of 1536 floats for a batch of texts: well under a MiB each batch, bounded far above.
const EMBEDDINGS_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The embedding model for knowledge bases (REQ-475), as raw strings: they are checked only while
 * RELAY_KNOWLEDGE_BASE is on (embeddingsSettings), so a stray value never stops a process that
 * doesn't use them. `mock` needs nothing and works offline; `openai` is any OpenAI-compatible
 * `/v1/embeddings`.
 */
export const EMBEDDINGS_ENV_SHAPE = {
  EMBEDDINGS_PROVIDER: raw,
  EMBEDDINGS_BASE_URL: raw,
  EMBEDDINGS_MODEL: raw,
  EMBEDDINGS_API_KEY: raw,
  EMBEDDINGS_SEND_DIMENSIONS: raw,
  EMBEDDINGS_TIMEOUT_MS: raw,
};

export type EmbeddingsRawEnv = {
  readonly [K in keyof typeof EMBEDDINGS_ENV_SHAPE]?: string | undefined;
};

export interface EmbeddingsEnv {
  readonly EMBEDDINGS_PROVIDER: 'mock' | 'openai';
  readonly EMBEDDINGS_BASE_URL?: string | undefined;
  readonly EMBEDDINGS_MODEL?: string | undefined;
  readonly EMBEDDINGS_API_KEY?: string | undefined;
  readonly EMBEDDINGS_SEND_DIMENSIONS: boolean;
  readonly EMBEDDINGS_TIMEOUT_MS: number;
}

/** https, or http on a loopback host; no query, fragment or credentials, since `/embeddings` is appended. */
function baseUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a URL';
  }
  const secure =
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!secure) return 'must be https (http only on localhost), since the key goes with every call';
  if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '')
    return 'must not carry a query, fragment or credentials';
  return null;
}

const STRICT = z.object({
  EMBEDDINGS_PROVIDER: z.enum(['mock', 'openai']).default('mock'),
  EMBEDDINGS_BASE_URL: z.string().optional(),
  EMBEDDINGS_MODEL: z.string().min(1).max(200).optional(),
  EMBEDDINGS_API_KEY: z.string().min(1).optional(),
  EMBEDDINGS_SEND_DIMENSIONS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  EMBEDDINGS_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
});

/** Checks the raw variables for a process with knowledge bases on: the settings, or what's wrong. */
export function embeddingsSettings(
  env: EmbeddingsRawEnv,
):
  | { readonly ok: true; readonly env: EmbeddingsEnv }
  | { readonly ok: false; readonly issues: { path: string; message: string }[] } {
  const parsed = STRICT.safeParse(env);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({
        path: String(i.path[0] ?? ''),
        message: i.message,
      })),
    };
  const e = parsed.data;
  const names = ['EMBEDDINGS_BASE_URL', 'EMBEDDINGS_MODEL', 'EMBEDDINGS_API_KEY'] as const;
  const issues =
    e.EMBEDDINGS_PROVIDER === 'mock'
      ? names
          .filter((name) => e[name] !== undefined)
          .map((path) => ({ path, message: 'is read only with EMBEDDINGS_PROVIDER=openai' }))
      : names
          .filter((name) => e[name] === undefined)
          .map((path) => ({ path, message: 'is required when EMBEDDINGS_PROVIDER=openai' }));
  const urlProblem =
    e.EMBEDDINGS_PROVIDER === 'openai' && e.EMBEDDINGS_BASE_URL !== undefined
      ? baseUrlProblem(e.EMBEDDINGS_BASE_URL)
      : null;
  if (urlProblem !== null) issues.push({ path: 'EMBEDDINGS_BASE_URL', message: urlProblem });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, env: e };
}

/** The configured embedder; call only with settings embeddingsSettings accepted. */
export function embedderFor(env: EmbeddingsEnv): Embedder {
  if (env.EMBEDDINGS_PROVIDER === 'mock') return createMockEmbedder();
  const { EMBEDDINGS_BASE_URL: baseUrl, EMBEDDINGS_MODEL: model, EMBEDDINGS_API_KEY: apiKey } = env;
  if (baseUrl === undefined || model === undefined || apiKey === undefined)
    throw new Error('EMBEDDINGS_PROVIDER=openai needs EMBEDDINGS_BASE_URL, _MODEL and _API_KEY');
  return createOpenAiEmbedder({
    baseUrl,
    model,
    apiKey,
    sendDimensions: env.EMBEDDINGS_SEND_DIMENSIONS,
    timeoutMs: env.EMBEDDINGS_TIMEOUT_MS,
    maxResponseBytes: EMBEDDINGS_MAX_RESPONSE_BYTES,
  });
}
