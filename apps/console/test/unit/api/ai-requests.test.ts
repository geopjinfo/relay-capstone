import { describe, expect, it } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import {
  getAiCapture,
  getAiRequestContent,
  listAiRequests,
  setAiCapture,
} from '../../../src/api/ai-requests.js';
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

  it('REQ-424: capture reads and changes and content reads go out without a stored bearer token', async () => {
    const tokens = createTokenStore(memoryStorage());
    tokens.set('tok-123');
    const capture = { enabled: false, retention_days: 7, updated_at: 'x' };
    const content = { request_id: 'a/b', created_at: 'x', messages: [], answer: null };
    const fake = fakeFetch({
      'GET /ai/capture': () => json(200, capture),
      'PUT /ai/capture': () => json(200, { before: capture, after: capture }),
      'GET /ai/requests/a%2Fb/content': () => json(200, content),
    });
    const client = createApiClient({ fetch: fake.fetch, tokens });
    const signal = new AbortController().signal;
    expect(await getAiCapture(client, signal)).toEqual(capture);
    await setAiCapture(client, { enabled: true, retention_days: 14 });
    // The id is one path segment, whatever it holds.
    expect(await getAiRequestContent(client, 'a/b', signal)).toEqual(content);
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /ai/capture',
      'PUT /ai/capture',
      'GET /ai/requests/a%2Fb/content',
    ]);
    expect(JSON.parse(fake.calls[1]?.body ?? 'null')).toEqual({
      enabled: true,
      retention_days: 14,
    });
    for (const call of fake.calls) expect(call.headers.get('authorization')).toBeNull();
  });
});
