import { describe, expect, it } from 'vitest';
import type { ApiClient, RequestOptions } from '../../../src/api/api-fetch.js';
import { API_TIMEOUT_MS } from '../../../src/api/api-fetch.js';
import {
  deleteKbDocument,
  KB_UPLOAD_TIMEOUT_MS,
  uploadKbDocument,
} from '../../../src/api/knowledge-bases.js';

function recording(): { client: ApiClient; seen: { path: string; options?: RequestOptions }[] } {
  const seen: { path: string; options?: RequestOptions }[] = [];
  const client: ApiClient = {
    openRunEvents: () => Promise.reject(new Error('not used')),
    // Only the request is under test, so every call is refused once it is recorded.
    request: (path: string, options?: RequestOptions): Promise<never> => {
      seen.push(options === undefined ? { path } : { path, options });
      return Promise.reject(new Error('recorded'));
    },
  };
  return { client, seen };
}

describe('REQ-475: knowledge base calls', () => {
  it('REQ-475: an upload waits past the api’s 120 s embedding budget; other calls keep the default', async () => {
    const { client, seen } = recording();
    await expect(
      uploadKbDocument(client, 'handbook', { title: 't', source: null, text: 'x' }),
    ).rejects.toThrow('recorded');
    await expect(deleteKbDocument(client, 'a.b', '7')).rejects.toThrow('recorded');
    expect(KB_UPLOAD_TIMEOUT_MS).toBeGreaterThan(120_000);
    expect(seen[0]?.path).toBe('/knowledge-bases/handbook/documents');
    expect(seen[0]?.options).toMatchObject({ method: 'POST', timeoutMs: KB_UPLOAD_TIMEOUT_MS });
    expect(seen[1]).toEqual({
      path: '/knowledge-bases/a.b/documents/7',
      options: { method: 'DELETE' },
    });
    expect(seen[1]?.options?.timeoutMs ?? API_TIMEOUT_MS).toBe(API_TIMEOUT_MS);
  });
});
