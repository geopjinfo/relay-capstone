import { createMockEmbedder, type Embedder } from '@relay/engine';
import { z } from 'zod';
import { createOpenAiEmbedder } from './openai-embedder.js';

const unsetIfEmpty = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

// Several vectors of 1536 floats each per text in a batch of 64: a few MiB, bounded well above that.
const EMBEDDINGS_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * The embedding model for knowledge bases (REQ-475), read by the api (uploads) and the worker
 * (queries). `mock` needs nothing and works offline; `openai` is any OpenAI-compatible
 * `/v1/embeddings`.
 */
export const EMBEDDINGS_ENV_SHAPE = {
  EMBEDDINGS_PROVIDER: z.enum(['mock', 'openai']).default('mock'),
  EMBEDDINGS_BASE_URL: unsetIfEmpty(z.url()),
  EMBEDDINGS_MODEL: unsetIfEmpty(z.string().min(1).max(200)),
  EMBEDDINGS_API_KEY: unsetIfEmpty(z.string().min(1)),
  EMBEDDINGS_SEND_DIMENSIONS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  EMBEDDINGS_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
};

export interface EmbeddingsEnv {
  readonly EMBEDDINGS_PROVIDER: 'mock' | 'openai';
  readonly EMBEDDINGS_BASE_URL?: string | undefined;
  readonly EMBEDDINGS_MODEL?: string | undefined;
  readonly EMBEDDINGS_API_KEY?: string | undefined;
  readonly EMBEDDINGS_SEND_DIMENSIONS: boolean;
  readonly EMBEDDINGS_TIMEOUT_MS: number;
}

/** Cross-field rules, checked only while knowledge bases are on. */
export function embeddingsIssues(env: EmbeddingsEnv): { path: string; message: string }[] {
  if (env.EMBEDDINGS_PROVIDER === 'mock')
    return (['EMBEDDINGS_BASE_URL', 'EMBEDDINGS_MODEL', 'EMBEDDINGS_API_KEY'] as const)
      .filter((name) => env[name] !== undefined)
      .map((path) => ({ path, message: 'is read only with EMBEDDINGS_PROVIDER=openai' }));
  return (['EMBEDDINGS_BASE_URL', 'EMBEDDINGS_MODEL', 'EMBEDDINGS_API_KEY'] as const)
    .filter((name) => env[name] === undefined)
    .map((path) => ({ path, message: 'is required when EMBEDDINGS_PROVIDER=openai' }));
}

/** The configured embedder; call only after embeddingsIssues found nothing. */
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
