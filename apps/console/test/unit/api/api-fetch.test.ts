import { describe, expect, it } from 'vitest';
import { API_TIMEOUT_MS, ApiError, createApiClient } from '../../../src/api/api-fetch.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { apiError, fakeFetch, json, memoryStorage } from '../../support/fake-api.js';

function setup(routes: Parameters<typeof fakeFetch>[0], opts: { timeoutMs?: number } = {}) {
  const tokens = createTokenStore(memoryStorage());
  tokens.set('tok-123');
  const fake = fakeFetch(routes);
  let n = 0;
  const client = createApiClient({
    fetch: fake.fetch,
    tokens,
    newRequestId: () => `req-${String(++n)}`,
    ...opts,
  });
  return { client, tokens, calls: fake.calls };
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('apiFetch', () => {
  it('REQ-038: sends the Bearer token and a request id on every call', async () => {
    const { client, calls } = setup({ 'GET /workflows': () => json(200, []) });
    const res = await client.request<unknown[]>('/workflows');
    expect(res).toEqual({ status: 200, body: [] });
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer tok-123');
    expect(calls[0]?.headers.get('x-request-id')).toBe('req-1');
  });

  it('REQ-050: uses a fresh request id per call', async () => {
    const { client, calls } = setup({
      'GET /runs': () => json(200, { runs: [], next_cursor: null }),
    });
    await client.request('/runs');
    await client.request('/runs');
    expect(calls.map((c) => c.headers.get('x-request-id'))).toEqual(['req-1', 'req-2']);
  });

  it('REQ-042: calls contract paths with no /api prefix and posts JSON', async () => {
    const { client, calls } = setup({
      'POST /approvals/apr_1/approve': () => json(200, { id: 'apr_1' }),
    });
    await client.request('/approvals/apr_1/approve', { method: 'POST', body: {} });
    expect(calls[0]?.path).toBe('/approvals/apr_1/approve');
    expect(calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(calls[0]?.body).toBe('{}');
  });

  it('REQ-037: parses the contract error into code, message, status and the response request id', async () => {
    const { client } = setup({
      'GET /workflows/nope': () =>
        apiError(404, 'not_found', 'workflow nope not found', { 'x-request-id': 'srv-9' }),
    });
    const err = await failure(client.request('/workflows/nope'));
    expect(err).toMatchObject({
      kind: 'http',
      status: 404,
      code: 'not_found',
      message: 'workflow nope not found',
      requestId: 'srv-9',
    });
  });

  it('REQ-037: a 5xx without a contract body gets a generic message, never the raw body', async () => {
    const { client } = setup({
      'GET /runs': () => new Response('<html>stack trace secret</html>', { status: 502 }),
    });
    const err = await failure(client.request('/runs'));
    expect(err.code).toBeNull();
    expect(err.message).toBe('The api answered 502 without details.');
    expect(err.message).not.toContain('secret');
    expect(err.requestId).toBe('req-1');
  });

  it('REQ-038: a 401 clears the token', async () => {
    const { client, tokens } = setup({
      'GET /workflows': () => apiError(401, 'unauthorized', 'bad token'),
    });
    const err = await failure(client.request('/workflows'));
    expect(err.status).toBe(401);
    expect(tokens.get()).toBeNull();
  });

  it('REQ-037: a network failure gets its own message', async () => {
    const { client } = setup({
      'GET /workflows': () => {
        throw new TypeError('fetch failed');
      },
    });
    const err = await failure(client.request('/workflows'));
    expect(err).toMatchObject({ kind: 'network', status: null, code: null });
    expect(err.message).toMatch(/couldn't reach the api/i);
  });

  it('REQ-037: a call that outlives the timeout fails as a timeout', async () => {
    const { client } = setup(
      {
        'GET /runs/run_1': () => new Promise<Response>(() => undefined),
      },
      { timeoutMs: 20 },
    );
    // The fake never answers; only the abort signal ends the wait.
    const slow = client.request('/runs/run_1');
    const err = await failure(slow);
    expect(err.kind).toBe('timeout');
  });

  it('REQ-037: the default timeout is 10 s', () => {
    expect(API_TIMEOUT_MS).toBe(10_000);
  });

  it('REQ-036: reads Retry-After into milliseconds', async () => {
    const { client } = setup({
      'GET /runs': () => apiError(503, 'database_busy', 'busy', { 'retry-after': '1' }),
    });
    const err = await failure(client.request('/runs'));
    expect(err.retryAfterMs).toBe(1000);
  });

  it('REQ-037: a caller abort is passed through, not turned into a banner error', async () => {
    const { client } = setup({ 'GET /runs': () => new Promise<Response>(() => undefined) });
    const controller = new AbortController();
    const pending = client.request('/runs', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.not.toBeInstanceOf(ApiError);
  });
});
