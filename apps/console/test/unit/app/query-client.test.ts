import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../src/api/api-fetch.js';
import { createQueryClient, retryDelay, shouldRetry } from '../../../src/app/query-client.js';

const http = (status: number, retryAfterMs: number | null = null) =>
  new ApiError({ kind: 'http', status, message: 'x', requestId: 'r', retryAfterMs });

describe('query retry policy', () => {
  it('REQ-036: retries network errors, timeouts and 503 at most twice', () => {
    for (const err of [
      new ApiError({ kind: 'network', message: 'x', requestId: 'r' }),
      new ApiError({ kind: 'timeout', message: 'x', requestId: 'r' }),
      http(503),
    ]) {
      expect([0, 1, 2].map((n) => shouldRetry(n, err))).toEqual([true, true, false]);
    }
  });

  it.each([400, 401, 403, 404, 409, 422, 500, 502])('REQ-036: never retries a %i', (status) => {
    expect(shouldRetry(0, http(status))).toBe(false);
  });

  it('REQ-036: does not retry errors that are not ApiError', () => {
    expect(shouldRetry(0, new Error('render bug'))).toBe(false);
  });

  it('REQ-036: waits Retry-After when the api sent it', () => {
    expect(retryDelay(0, http(503, 3000))).toBe(3000);
    expect(retryDelay(0, http(503))).toBe(1000);
    expect(retryDelay(1, http(503))).toBe(2000);
  });

  it('REQ-036: mutations never retry', () => {
    expect(createQueryClient().getDefaultOptions().mutations?.retry).toBe(0);
  });
});
