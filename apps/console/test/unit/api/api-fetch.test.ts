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
    expect(res).toEqual({ status: 200, body: [], raw: '[]' });
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer tok-123');
    expect(calls[0]?.headers.get('x-request-id')).toBe('req-1');
  });

  it('REQ-038: bearer sends that token once and a 401 on it leaves the stored token', async () => {
    const { client, tokens, calls } = setup({
      'GET /workflows': () => apiError(401, 'unauthorized', 'bad token'),
    });
    await expect(client.request('/workflows', { bearer: 'pasted' })).rejects.toThrow('bad token');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer pasted');
    expect(tokens.get()).toBe('tok-123');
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

  it('REQ-283: keeps the contract error details of a 422, and has none when the body has none', async () => {
    const detail = { code: 'invalid_eval_case', path: 'cases.0.expected.category', message: 'x' };
    const { client } = setup({
      'POST /ai/eval-suites/triage': () =>
        json(422, {
          error: { code: 'invalid_eval_case', message: 'bad case', details: [detail, { path: 1 }] },
        }),
      'POST /ai/eval-suites/other': () => apiError(422, 'invalid_body', 'bad body'),
    });
    const withDetails = await failure(client.request('/ai/eval-suites/triage', { method: 'POST' }));
    expect(withDetails.details).toEqual([detail]);
    const without = await failure(client.request('/ai/eval-suites/other', { method: 'POST' }));
    expect(without.details).toEqual([]);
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
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('REQ-050: the default request id is a UUID from crypto.randomUUID', async () => {
    const tokens = createTokenStore(memoryStorage());
    const fake = fakeFetch({ 'GET /runs': () => json(200, { runs: [], next_cursor: null }) });
    await createApiClient({ fetch: fake.fetch, tokens }).request('/runs');
    expect(fake.calls[0]?.headers.get('x-request-id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('REQ-038: a late 401 from an old token leaves a newly entered token alone', async () => {
    let answer: (r: Response) => void = () => undefined;
    const { client, tokens } = setup({
      'GET /approvals?status=pending': () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const late = client.request('/approvals?status=pending');
    await Promise.resolve();
    tokens.set('fresh-token');
    answer(apiError(401, 'unauthorized', 'bad token'));
    await failure(late);
    expect(tokens.get()).toBe('fresh-token');
  });

  it('REQ-037: a timeout while the body streams is still a timeout', async () => {
    const { client } = setup(
      {
        // Headers arrive, then the body stalls; like real fetch, the stream errors on abort.
        'GET /runs/run_1': (call) =>
          new Response(
            new ReadableStream({
              start(controller) {
                call.signal?.addEventListener('abort', () => {
                  controller.error(new DOMException('aborted', 'TimeoutError'));
                });
              },
            }),
            { status: 200 },
          ),
      },
      { timeoutMs: 20 },
    );
    const err = await failure(client.request('/runs/run_1'));
    expect(err.kind).toBe('timeout');
  });

  it('REQ-037: a 2xx body that is not JSON is an error, not undefined', async () => {
    const { client } = setup({
      'GET /workflows': () => new Response('<!doctype html>', { status: 200 }),
    });
    const err = await failure(client.request('/workflows'));
    expect(err).toMatchObject({ kind: 'http', status: 200, code: null });
  });

  it('REQ-335: an NDJSON answer comes back as one value per line', async () => {
    const { client, calls } = setup({
      'POST /sandbox/simulate': () =>
        new Response('{"type":"step","seq":1}\n{"type":"end"}\n', {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        }),
    });
    const res = await client.request('/sandbox/simulate', {
      method: 'POST',
      body: {},
      ndjson: true,
    });
    expect(res.body).toEqual([{ type: 'step', seq: 1 }, { type: 'end' }]);
    expect(calls[0]?.headers.get('accept')).toBe('application/x-ndjson, application/json');
  });

  it('REQ-335: an NDJSON line that is not JSON is an error, and errors still read as JSON', async () => {
    const { client } = setup({
      'POST /a': () => new Response('{"ok":1}\n<html>\n', { status: 200 }),
      'POST /b': () => apiError(422, 'invalid_definition', 'bad'),
    });
    expect(await failure(client.request('/a', { method: 'POST', ndjson: true }))).toMatchObject({
      kind: 'http',
      status: 200,
      code: null,
    });
    expect(await failure(client.request('/b', { method: 'POST', ndjson: true }))).toMatchObject({
      status: 422,
      code: 'invalid_definition',
    });
  });

  it('REQ-037: an empty 2xx body is fine', async () => {
    const { client } = setup({ 'POST /x': () => new Response(null, { status: 204 }) });
    expect(await client.request('/x', { method: 'POST' })).toEqual({
      status: 204,
      body: undefined,
      raw: '',
    });
  });

  it('REQ-036: caps Retry-After at 10 s', async () => {
    const { client } = setup({
      'GET /runs': () => apiError(503, 'database_busy', 'busy', { 'retry-after': '3600' }),
    });
    expect((await failure(client.request('/runs'))).retryAfterMs).toBe(10_000);
  });
});

it.each([403, 404, 409, 502])(
  'REQ-252: a settings PUT preserves HTTP %i and the contract error',
  async (status) => {
    const { client, calls } = setup({
      'PUT /secrets/DEPLOY': () => apiError(status, 'write_failed', 'Secret write rejected'),
    });
    const error = await failure(
      client.request('/secrets/DEPLOY', {
        method: 'PUT',
        body: { value: 'fixture' },
      }),
    );
    expect(error).toMatchObject({
      kind: 'http',
      status,
      code: 'write_failed',
      message: 'Secret write rejected',
    });
    expect(calls.map(({ method, body }) => [method, body])).toEqual([
      ['PUT', '{"value":"fixture"}'],
    ]);
  },
);
