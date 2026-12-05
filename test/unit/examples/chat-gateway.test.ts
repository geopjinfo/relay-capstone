import { afterEach, describe, expect, it, vi } from 'vitest';
import { sign as relaySign } from '../../../apps/api/src/lib/standard-webhooks.js';
import {
  discoverHook,
  forward,
  normalize,
  sign,
  startGateway,
  type GatewayConfig,
} from '../../../examples/chat-gateway/gateway.js';

const KEY = Buffer.alloc(32, 7);
const base: GatewayConfig = {
  relayUrl: 'http://relay.test',
  token: 'tok',
  workflowId: 'wf_chat_intake',
  hookSecret: 'hook-secret',
  sleep: () => Promise.resolve(),
};

interface Call {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

/** A fetch that answers from `replies` in order and records each call. */
function fakeFetch(replies: (() => Response)[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: input instanceof Request ? input.url : input.toString(),
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const next = replies[calls.length - 1];
    if (next === undefined) return Promise.reject(new Error('no reply left'));
    return Promise.resolve(next());
  };
  return { fetch: fn, calls };
}

const json =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

describe('chat gateway example (REQ-624)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('REQ-624: normalizes text and pulls out an order id, so the workflow routes on fields', () => {
    expect(normalize({ session_id: 's1', text: '  where is   ORD_2001 ? ' })).toEqual({
      session_id: 's1',
      text: 'where is ORD_2001 ?',
      order_id: 'ord_2001',
    });
    expect(normalize({ session_id: 's1', text: 'do you ship to Canada?' })).toEqual({
      session_id: 's1',
      text: 'do you ship to Canada?',
    });
    expect(normalize({ session_id: 's1', text: '   ' })).toEqual({ session_id: 's1' });
    expect(normalize({ session_id: 's1', text: 'x'.repeat(5000) }).text).toHaveLength(2000);
  });

  it('REQ-624: signs exactly as Relay verifies a Standard Webhooks signature', () => {
    const secret = `whsec_${KEY.toString('base64')}`;
    expect(sign(secret, 'msg_1', '1700000000', '{"a":1}')).toBe(
      `v1,${relaySign(KEY, 'msg_1', '1700000000', '{"a":1}')}`,
    );
  });

  it('REQ-624: finds the hook through discovery, paging until the workflow appears', async () => {
    const { fetch, calls } = fakeFetch([
      json(200, {
        workflows: [{ id: 'wf_other', trigger: { type: 'manual' } }],
        next_cursor: 'c1',
      }),
      json(200, {
        workflows: [
          { id: 'wf_chat_intake', trigger: { type: 'webhook', path: '/hooks/wf_chat_intake' } },
        ],
        next_cursor: null,
      }),
    ]);
    await expect(discoverHook({ ...base, fetch })).resolves.toBe('/hooks/wf_chat_intake');
    expect(calls.map((c) => c.url)).toEqual([
      'http://relay.test/catalog/workflows',
      'http://relay.test/catalog/workflows?cursor=c1',
    ]);
    expect(calls[0]?.headers['authorization']).toBe('Bearer tok');
  });

  it('REQ-624: a 422 input_invalid is the caller’s 400 and is never retried', async () => {
    const { fetch, calls } = fakeFetch([
      json(422, {
        error: { code: 'input_invalid', message: 'trigger.body.session_id must be string' },
      }),
    ]);
    const signed = { ...base, fetch, signingSecret: `whsec_${KEY.toString('base64')}` };
    await expect(forward(signed, '/hooks/wf_chat_intake', { session_id: 's' })).resolves.toEqual({
      status: 400,
      reason: 'trigger.body.session_id must be string',
    });
    expect(calls).toHaveLength(1);
  });

  it('REQ-624: with signing, a 503 is retried with the same webhook-id, so the run starts once', async () => {
    const { fetch, calls } = fakeFetch([
      json(503, { error: { code: 'unavailable', message: 'draining' } }),
      json(202, { run_id: 'run_1' }, { 'idempotent-replayed': 'true' }),
    ]);
    const signed = { ...base, fetch, signingSecret: `whsec_${KEY.toString('base64')}` };
    await expect(forward(signed, '/hooks/wf_chat_intake', { session_id: 's' })).resolves.toEqual({
      status: 202,
      runId: 'run_1',
      replayed: true,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers['webhook-id']).toBe(calls[1]?.headers['webhook-id']);
    expect(calls[0]?.headers['x-relay-secret']).toBe('hook-secret');
    expect(calls[0]?.body).toBe('{"session_id":"s"}');
  });

  it('REQ-624: without signing nothing is retried, since a lost answer may mean a run started', async () => {
    const { fetch, calls } = fakeFetch([json(503, { error: { message: 'draining' } })]);
    await expect(
      forward({ ...base, fetch }, '/hooks/wf_chat_intake', { session_id: 's' }),
    ).resolves.toEqual({ status: 502, reason: '503 draining' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers['webhook-id']).toBeUndefined();
  });

  it('REQ-624: with signing, a connection error, a 429 and a 5xx are retried, three attempts at most', async () => {
    const now = vi.spyOn(Date, 'now');
    now
      .mockReturnValueOnce(1_000_000)
      .mockReturnValueOnce(1_002_000)
      .mockReturnValueOnce(1_004_000);
    const { fetch, calls } = fakeFetch([
      () => {
        throw new Error('connect ECONNREFUSED');
      },
      json(429, { error: { message: 'slow down' } }),
      json(503, { error: { message: 'draining' } }),
      json(202, { run_id: 'run_never' }),
    ]);
    const sleeps: number[] = [];
    const signed = {
      ...base,
      fetch,
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      signingSecret: `whsec_${KEY.toString('base64')}`,
    };
    await expect(forward(signed, '/hooks/wf_chat_intake', { session_id: 's' })).resolves.toEqual({
      status: 502,
      reason: '503 draining',
    });
    expect(calls).toHaveLength(3);
    // One webhook-id for every attempt, but each attempt is signed with its own timestamp.
    expect(new Set(calls.map((c) => c.headers['webhook-id'])).size).toBe(1);
    expect(calls.map((c) => c.headers['webhook-timestamp'])).toEqual(['1000', '1002', '1004']);
    // No wait after the last attempt.
    expect(sleeps).toHaveLength(2);
  });

  it('REQ-624: a 404 from the hook marks the discovered path stale', async () => {
    const { fetch } = fakeFetch([json(404, { error: { message: 'not found' } })]);
    await expect(
      forward({ ...base, fetch }, '/hooks/wf_old', { session_id: 's' }),
    ).resolves.toEqual({ status: 502, reason: '404 not found', stale: true });
  });

  it('REQ-624: discovery gives up when the api repeats a cursor instead of paging forever', async () => {
    const page = json(200, { workflows: [], next_cursor: 'c1' });
    const { fetch, calls } = fakeFetch([page, page, page]);
    await expect(discoverHook({ ...base, fetch })).rejects.toThrow('discovery repeated a cursor');
    expect(calls).toHaveLength(2);
  });

  it('REQ-624: an oversized widget message gets 413 and the gateway still serves the next one', async () => {
    const gw = await startGateway({ ...base, relayUrl: 'http://127.0.0.1:1' }, 0);
    try {
      const big = await fetch(gw.url, { method: 'POST', body: 'x'.repeat(40_000) });
      expect(big.status).toBe(413);
      const bad = await fetch(gw.url, { method: 'POST', body: 'not json' });
      expect(bad.status).toBe(400);
    } finally {
      await gw.stop();
    }
  });
});
