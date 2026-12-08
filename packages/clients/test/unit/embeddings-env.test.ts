import { MOCK_EMBEDDING_MODEL } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  embedderFor,
  embeddingsSettings,
  type EmbeddingsEnv,
  type EmbeddingsRawEnv,
} from '../../src/ai/embeddings-env.js';

const OPENAI: EmbeddingsRawEnv = {
  EMBEDDINGS_PROVIDER: 'openai',
  EMBEDDINGS_BASE_URL: 'https://embeddings.example.com/v1',
  EMBEDDINGS_MODEL: 'text-embedding-3-small',
  EMBEDDINGS_API_KEY: 'placeholder-key',
};
const pathsOf = (env: EmbeddingsRawEnv) => {
  const res = embeddingsSettings(env);
  return res.ok ? [] : res.issues.map((i) => i.path);
};
const settings = (env: EmbeddingsRawEnv): EmbeddingsEnv => {
  const res = embeddingsSettings(env);
  if (!res.ok) throw new Error(JSON.stringify(res.issues));
  return res.env;
};

describe('embeddings env', () => {
  it('REQ-475: nothing set is the offline mock; openai builds a client for the configured model', () => {
    expect(settings({})).toEqual({
      EMBEDDINGS_PROVIDER: 'mock',
      EMBEDDINGS_SEND_DIMENSIONS: true,
      EMBEDDINGS_TIMEOUT_MS: 30_000,
    });
    expect(embedderFor(settings({})).model).toBe(MOCK_EMBEDDING_MODEL);
    const openai = settings({ ...OPENAI, EMBEDDINGS_SEND_DIMENSIONS: 'false' });
    expect(openai.EMBEDDINGS_SEND_DIMENSIONS).toBe(false);
    expect(embedderFor(openai).model).toBe('text-embedding-3-small');
    expect(settings({ ...OPENAI, EMBEDDINGS_BASE_URL: 'http://localhost:9001/v1' })).toBeTruthy();
  });

  it('REQ-475: openai needs its variables; mock refuses them; bad values and insecure URLs are refused', () => {
    expect(pathsOf({ EMBEDDINGS_PROVIDER: 'openai' })).toEqual([
      'EMBEDDINGS_BASE_URL',
      'EMBEDDINGS_MODEL',
      'EMBEDDINGS_API_KEY',
    ]);
    expect(pathsOf({ EMBEDDINGS_API_KEY: 'k' })).toEqual(['EMBEDDINGS_API_KEY']);
    expect(pathsOf({ EMBEDDINGS_PROVIDER: 'cohere' })).toEqual(['EMBEDDINGS_PROVIDER']);
    expect(pathsOf({ EMBEDDINGS_TIMEOUT_MS: '10' })).toEqual(['EMBEDDINGS_TIMEOUT_MS']);
    for (const url of [
      'http://embeddings.example.com/v1',
      'ftp://embeddings.example.com/v1',
      'https://embeddings.example.com/v1?x=1',
      'https://user:pw@embeddings.example.com/v1',
      'not a url',
    ])
      expect(pathsOf({ ...OPENAI, EMBEDDINGS_BASE_URL: url }), url).toEqual([
        'EMBEDDINGS_BASE_URL',
      ]);
    expect(() =>
      embedderFor({
        EMBEDDINGS_PROVIDER: 'openai',
        EMBEDDINGS_SEND_DIMENSIONS: true,
        EMBEDDINGS_TIMEOUT_MS: 1000,
      }),
    ).toThrow(/needs EMBEDDINGS_BASE_URL/);
  });
});
