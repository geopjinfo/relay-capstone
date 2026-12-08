import { describe, expect, it, vi } from 'vitest';
import {
  allowedUrl,
  createRelayApi,
  RouteNotAllowedError,
} from '../../src/api-client/relay-api.js';

const BASE = 'http://relay.test:8080';
const KEY = `rly_test_${'a'.repeat(36)}`;

function stubFetch(status: number, body: unknown) {
  return vi.fn<typeof fetch>(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
}

describe('allowlisted api client (REQ-131, REQ-132)', () => {
  it('REQ-131: allows the four routes and nothing else', () => {
    expect(allowedUrl(BASE, 'GET', '/workflows').pathname).toBe('/workflows');
    expect(allowedUrl(BASE, 'POST', '/workflows/wf_a/trigger').pathname).toBe(
      '/workflows/wf_a/trigger',
    );
    expect(allowedUrl(BASE, 'GET', '/runs/run_1-2').pathname).toBe('/runs/run_1-2');
    expect(allowedUrl(BASE, 'POST', '/runs/run_1/cancel').pathname).toBe('/runs/run_1/cancel');
    for (const [method, path] of [
      ['POST', '/workflows'],
      ['GET', '/workflows/wf_a/trigger'],
      ['POST', '/approvals/apr_1/approve'],
      ['POST', '/approvals/apr_1/reject'],
      ['GET', '/runs/run_1?steps=summary'],
      ['GET', '/runs/run_1#x'],
      ['DELETE', '/runs/run_1'],
      ['GET', 'https://evil.test/workflows'],
      ['GET', '//evil.test/workflows'],
    ] as const)
      expect(() => allowedUrl(BASE, method, path), `${method} ${path}`).toThrow(
        RouteNotAllowedError,
      );
  });

  it('REQ-132: ids that try to walk the path never send a request to the approval routes', async () => {
    const fetch = stubFetch(200, {});
    const api = createRelayApi({ baseUrl: BASE, apiKey: KEY, timeoutMs: 1000, fetch });
    for (const id of [
      '../approvals/apr_1/approve?',
      '%2e%2e/approvals/apr_1/approve',
      '..%2Fapprovals%2Fapr_1%2Fapprove',
      '..',
      'run_1#',
      'run_1/../../approvals/apr_1/reject',
    ]) {
      await expect(
        api.getRun(id).then(
          () => 'sent',
          (e: unknown) => e,
        ),
      ).resolves.toBeInstanceOf(RouteNotAllowedError);
      await expect(api.cancelRun(id).catch((e: unknown) => e)).resolves.toBeInstanceOf(
        RouteNotAllowedError,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('REQ-471: sends the API key as a bearer token, with a timeout and no redirects', async () => {
    const fetch = stubFetch(202, { run_id: 'run_9', status: 'queued' });
    const api = createRelayApi({ baseUrl: BASE, apiKey: KEY, timeoutMs: 1000, fetch });
    await expect(api.startRun('wf_a', { order: 1 })).resolves.toEqual({
      ok: true,
      value: { run_id: 'run_9', status: 'queued' },
    });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toEqual(new URL(`${BASE}/workflows/wf_a/trigger`));
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify({ input: { order: 1 } }),
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('REQ-131: an api refusal keeps its error code; a bad body or no answer gets one of ours', async () => {
    const refusal = { error: { code: 'forbidden', message: 'This key lacks runs:write' } };
    const api = (fetch: typeof globalThis.fetch) =>
      createRelayApi({ baseUrl: BASE, apiKey: KEY, timeoutMs: 50, fetch });
    await expect(api(stubFetch(403, refusal)).startRun('wf_a', {})).resolves.toEqual({
      ok: false,
      code: 'forbidden',
      message: 'This key lacks runs:write',
    });
    await expect(api(stubFetch(200, { nope: true })).getRun('run_1')).resolves.toMatchObject({
      ok: false,
      code: 'api_invalid_response',
    });
    await expect(api(stubFetch(502, 'bad gateway')).getRun('run_1')).resolves.toMatchObject({
      ok: false,
      code: 'api_error',
    });
    const down = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('fetch failed')));
    await expect(api(down).listWorkflows()).resolves.toMatchObject({
      ok: false,
      code: 'api_unreachable',
    });
    const slow = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const reason: unknown = init.signal?.reason;
            reject(reason instanceof Error ? reason : new Error('aborted'));
          });
        }),
    );
    await expect(api(slow).listWorkflows()).resolves.toMatchObject({
      ok: false,
      code: 'api_timeout',
    });
  });
});
