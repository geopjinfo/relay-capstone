import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { listAiRequests } from '../../../src/api/ai-requests.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { fakeFetch, json, memoryStorage } from '../../support/fake-api.js';

describe('REQ-419: AI request log call', () => {
  it('REQ-419: pages with the cursor and never sends a stored bearer token', async () => {
    const tokens = createTokenStore(memoryStorage());
    tokens.set('tok-123');
    const page = { requests: [], next_cursor: null };
    const fake = fakeFetch({
      'GET /ai/requests': () => json(200, page),
      'GET /ai/requests?model=m1&cursor=c%2F1': () => json(200, page),
    });
    const client = createApiClient({ fetch: fake.fetch, tokens });
    const signal = new AbortController().signal;
    expect(await listAiRequests(client, new URLSearchParams(), null, signal)).toEqual(page);
    const params = new URLSearchParams({ model: 'm1' });
    expect(await listAiRequests(client, params, 'c/1', signal)).toEqual(page);
    // The page's own params are left as they were, so the next page reuses them.
    expect(params.toString()).toBe('model=m1');
    expect(fake.calls.map((c) => c.path)).toEqual([
      '/ai/requests',
      '/ai/requests?model=m1&cursor=c%2F1',
    ]);
    for (const call of fake.calls) expect(call.headers.get('authorization')).toBeNull();
  });
});
