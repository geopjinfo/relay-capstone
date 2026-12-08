import { MOCK_EMBEDDING_MODEL } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { embedderFor, embeddingsIssues, type EmbeddingsEnv } from '../../src/ai/embeddings-env.js';

const MOCK: EmbeddingsEnv = {
  EMBEDDINGS_PROVIDER: 'mock',
  EMBEDDINGS_SEND_DIMENSIONS: true,
  EMBEDDINGS_TIMEOUT_MS: 30_000,
};
const OPENAI: EmbeddingsEnv = {
  ...MOCK,
  EMBEDDINGS_PROVIDER: 'openai',
  EMBEDDINGS_BASE_URL: 'https://embeddings.example.com/v1',
  EMBEDDINGS_MODEL: 'text-embedding-3-small',
  EMBEDDINGS_API_KEY: 'placeholder-key',
};

describe('embeddings env', () => {
  it('REQ-475: mock builds the offline embedder; openai builds a client for the configured model', () => {
    expect(embeddingsIssues(MOCK)).toEqual([]);
    expect(embedderFor(MOCK).model).toBe(MOCK_EMBEDDING_MODEL);
    expect(embeddingsIssues(OPENAI)).toEqual([]);
    expect(embedderFor(OPENAI).model).toBe('text-embedding-3-small');
  });

  it('REQ-475: openai without its variables is refused, and building one anyway throws', () => {
    const bare: EmbeddingsEnv = { ...MOCK, EMBEDDINGS_PROVIDER: 'openai' };
    expect(embeddingsIssues(bare).map((i) => i.path)).toEqual([
      'EMBEDDINGS_BASE_URL',
      'EMBEDDINGS_MODEL',
      'EMBEDDINGS_API_KEY',
    ]);
    expect(() => embedderFor(bare)).toThrow(/needs EMBEDDINGS_BASE_URL/);
    expect(embeddingsIssues({ ...MOCK, EMBEDDINGS_API_KEY: 'k' })).toEqual([
      { path: 'EMBEDDINGS_API_KEY', message: 'is read only with EMBEDDINGS_PROVIDER=openai' },
    ]);
  });
});
