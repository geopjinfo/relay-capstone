import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANTHROPIC_VERSION,
  fromMessagesResponse,
  toMessagesRequest,
} from '../../src/clients/anthropic-messages.js';
import { createConnectionClient } from '../../src/clients/connection-client.js';
import type { ProviderApi, UpstreamCall, UpstreamResult } from '../../src/domain/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import type {
  ConnectionRepository,
  NewConnection,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';

const apiKey = `sk-${randomUUID()}`;
const SCHEMA = {
  type: 'object',
  properties: { label: { enum: ['refund', 'other'] } },
  required: ['label'],
  additionalProperties: false,
};
const CHAT = {
  messages: [
    { role: 'system', content: 'Classify the ticket.' },
    { role: 'user', content: 'I want my money back' },
  ],
  temperature: 0,
  top_p: 1,
  response_format: { type: 'json_schema', json_schema: { name: 'triage', schema: SCHEMA } },
};
const MESSAGE = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'messages-model',
  content: [
    { type: 'thinking', thinking: '' },
    { type: 'text', text: '{"label":' },
    { type: 'text', text: '"refund"}' },
  ],
  stop_reason: 'end_turn',
  usage: { input_tokens: 40, output_tokens: 7, cache_read_input_tokens: 10 },
};
const call = (body: Record<string, unknown>, timeoutMs = 1_000): UpstreamCall => ({
  target: { provider: 'conn', model: 'messages-model' },
  body,
  timeoutMs,
});

type Exchange = typeof clients.exchange;
type Sent = Parameters<Exchange>[0];

function answer(status: number, body: unknown) {
  const sent: Sent[] = [];
  const spy = vi.spyOn(clients, 'exchange').mockImplementation((req) => {
    sent.push(req);
    return Promise.resolve({ status, headers: {}, tooLarge: false, unparsedJson: false, body });
  });
  return { sent, spy };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider adapters (REQ-413)', () => {
  it('REQ-413: a chat body maps to a Messages request with native structured output and no sampling fields', () => {
    const mapped = toMessagesRequest(
      {
        ...CHAT,
        messages: [
          ...CHAT.messages,
          { role: 'developer', content: [{ type: 'text', text: 'Answer in JSON.' }] },
          { role: 'user', content: 'Order 42.' },
        ],
        stop: 'END',
      },
      'messages-model',
    );
    expect(mapped).toEqual({
      ok: true,
      body: {
        model: 'messages-model',
        max_tokens: 4_096,
        system: 'Classify the ticket.\n\nAnswer in JSON.',
        messages: [{ role: 'user', content: 'I want my money back\n\nOrder 42.' }],
        stop_sequences: ['END'],
        output_config: { format: { type: 'json_schema', schema: SCHEMA } },
      },
    });
    expect(toMessagesRequest({ ...CHAT, max_tokens: 300 }, 'm')).toMatchObject({
      body: { max_tokens: 300 },
    });
    expect(
      toMessagesRequest({ ...CHAT, max_completion_tokens: 50, max_tokens: 300 }, 'm'),
    ).toMatchObject({ body: { max_tokens: 50 } });
  });

  it('REQ-413: a request the Messages adapter cannot carry is refused before any call', async () => {
    const { spy } = answer(200, MESSAGE);
    const client = createConnectionClient({
      timeoutMs: 1_000,
      maxResponseBytes: 4_096,
      signal: new AbortController().signal,
      log: { warn: () => undefined },
    });
    const user = { role: 'user', content: 'hi' };
    const cases: Record<string, unknown>[] = [
      { messages: [{ role: 'tool', content: 'x' }] },
      { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] },
      { messages: [{ role: 'assistant', content: 'first' }, user] },
      { messages: [user], tools: [{ type: 'function' }] },
      { messages: [user], stream: true },
      { messages: [user], response_format: { type: 'json_schema', json_schema: { name: 'x' } } },
      { messages: 'hi' },
      { messages: [{ role: 'user', content: '' }] },
    ];
    try {
      for (const body of cases) {
        expect(
          await client.complete('https://api.example.com/v1', apiKey, call(body), 'anthropic'),
        ).toMatchObject({ kind: 'failed', failure: 'rejected', status: 400 });
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('REQ-413: a Messages response normalises to a completion with text only, finish reason and usage', () => {
    expect(fromMessagesResponse(MESSAGE)).toEqual({
      id: 'msg_1',
      object: 'chat.completion',
      model: 'messages-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{"label":"refund"}' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 7, total_tokens: 57 },
    });
    const finish = (stop_reason: string, finish_reason: string) => {
      expect(fromMessagesResponse({ ...MESSAGE, stop_reason })).toMatchObject({
        choices: [{ finish_reason }],
      });
    };
    finish('max_tokens', 'length');
    finish('stop_sequence', 'stop');
    finish('refusal', 'content_filter');
    expect(fromMessagesResponse({ ...MESSAGE, stop_reason: 'tool_use' })).toBeUndefined();
    expect(fromMessagesResponse({ ...MESSAGE, usage: {} })).not.toHaveProperty('usage');
    expect(fromMessagesResponse({ type: 'error', error: { type: 'x' } })).toBeUndefined();
  });

  it('REQ-413 (D-2662): every outbound call carries the client signal, so shutdown cancels it', async () => {
    const seen: AbortSignal[] = [];
    vi.spyOn(clients, 'exchange').mockImplementation((_req, opts) => {
      seen.push(opts.signal);
      return Promise.resolve({
        status: 200,
        headers: {},
        tooLarge: false,
        unparsedJson: false,
        body: MESSAGE,
      });
    });
    const stop = new AbortController();
    const client = createConnectionClient({
      timeoutMs: 1_000,
      maxResponseBytes: 4_096,
      signal: stop.signal,
      log: { warn: () => undefined },
    });
    try {
      await client.complete('https://api.example.com/v1', apiKey, call(CHAT), 'anthropic');
      await client.probe('https://api.example.com/v1', apiKey, ['m'], 'openai');
      expect(seen).toHaveLength(2);
      stop.abort();
      expect(seen.every((s) => s.aborted)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('REQ-413: the Messages adapter sends the key as x-api-key with the pinned version and reports usage', async () => {
    const { sent } = answer(200, MESSAGE);
    const client = createConnectionClient({
      timeoutMs: 1_000,
      maxResponseBytes: 4_096,
      signal: new AbortController().signal,
      log: { warn: () => undefined },
    });
    try {
      const result = await client.complete(
        'https://api.example.com/v1/',
        apiKey,
        call(CHAT),
        'anthropic',
      );
      expect(result).toMatchObject({
        kind: 'ok',
        usage: { prompt: 50, completion: 7 },
        body: { choices: [{ message: { content: '{"label":"refund"}' } }] },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        method: 'POST',
        url: 'https://api.example.com/v1/messages',
        headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      });
      expect(sent[0]?.headers).not.toHaveProperty('authorization');
      expect(sent[0]?.json).not.toHaveProperty('temperature');
    } finally {
      await client.close();
    }
  });

  it('REQ-413: both adapter families map provider errors to the same Prism failures', async () => {
    const client = createConnectionClient({
      timeoutMs: 1_000,
      maxResponseBytes: 4_096,
      signal: new AbortController().signal,
      log: { warn: () => undefined },
    });
    const providerError = (type: string) => ({ type: 'error', error: { type, message: 'no' } });
    const table: [number, unknown, Partial<UpstreamResult>][] = [
      [429, providerError('rate_limit_error'), { failure: 'rate_limited', status: 429 }],
      [529, providerError('overloaded_error'), { failure: 'unavailable', status: 529 }],
      [500, providerError('api_error'), { failure: 'unavailable', status: 500 }],
      [401, providerError('authentication_error'), { failure: 'rejected', status: 401 }],
      [403, providerError('permission_error'), { failure: 'rejected', status: 403 }],
      [400, providerError('invalid_request_error'), { failure: 'rejected', status: 400 }],
      [302, {}, { failure: 'unavailable', status: 302 }],
      [200, { ...MESSAGE, content: [{ type: 'text', text: apiKey }] }, { failure: 'unavailable' }],
      [200, { nope: true }, { failure: 'unavailable' }],
      [
        200,
        {
          ...MESSAGE,
          content: [
            { type: 'text', text: apiKey.slice(0, 10) },
            { type: 'text', text: apiKey.slice(10) },
          ],
        },
        { failure: 'unavailable', message: 'unsafe upstream response' },
      ],
    ];
    try {
      for (const api of ['openai', 'anthropic'] as const satisfies readonly ProviderApi[]) {
        for (const [status, body, expected] of table) {
          const echoes = status === 200 && JSON.stringify(body).includes(apiKey.slice(10));
          const okBody =
            api === 'openai' && echoes ? { choices: [{ message: { content: apiKey } }] } : body;
          answer(status, okBody);
          const result = await client.complete(
            'https://api.example.com/v1',
            apiKey,
            call(CHAT),
            api,
          );
          expect(result, `${api} ${String(status)}`).toMatchObject({ kind: 'failed', ...expected });
          vi.restoreAllMocks();
        }
      }
    } finally {
      await client.close();
    }
  });

  it('REQ-413: the Messages probe sends one one-token request and passes only on a real message', async () => {
    const client = createConnectionClient({
      timeoutMs: 1_000,
      maxResponseBytes: 4_096,
      signal: new AbortController().signal,
      log: { warn: () => undefined },
    });
    try {
      const good = answer(200, MESSAGE);
      expect(
        await client.probe('https://api.example.com/v1', apiKey, ['messages-model'], 'anthropic'),
      ).toBe(true);
      expect(good.sent[0]).toMatchObject({
        url: 'https://api.example.com/v1/messages',
        json: { model: 'messages-model', max_tokens: 1 },
        headers: { 'x-api-key': apiKey },
      });
      vi.restoreAllMocks();
      answer(401, { type: 'error', error: { type: 'authentication_error', message: 'no' } });
      expect(
        await client.probe('https://api.example.com/v1', apiKey, ['messages-model'], 'anthropic'),
      ).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe('provider adapters through connections (REQ-413)', () => {
  const workspace = randomUUID();
  const base = 'https://api.example.com/v1';
  const allowlist = [
    {
      provider: 'anthropic',
      baseUrl: base,
      api: 'anthropic' as const,
      prices: { 'messages-model': { inputPerMillion: 100, outputPerMillion: 200 } },
    },
  ];

  function connections() {
    const rows: StoredConnection[] = [];
    const repo: ConnectionRepository = {
      insert: (row: NewConnection) => {
        rows.push({ ...row, currentRevoked: false, previous: null });
        return Promise.resolve(true);
      },
      list: () => Promise.resolve(rows),
      find: (_scope, id) => Promise.resolve(rows.find((row) => row.id === id)),
      setEnabled: (_scope, id, enabled) => {
        const row = rows.find((r) => r.id === id);
        if (row === undefined) return Promise.resolve(undefined);
        Object.assign(row, { enabled });
        return Promise.resolve(row);
      },
      rotate: (_scope, id, key) => {
        const row = rows.find((r) => r.id === id);
        if (row === undefined) return Promise.resolve('not_found' as const);
        const { secretRef, kekId, wrappedKey, ciphertext } = row;
        Object.assign(row, {
          previous: { secretRef, kekId, wrappedKey, ciphertext },
          secretRef: key.secretRef,
          kekId: key.kekId,
          wrappedKey: key.wrappedKey,
          ciphertext: key.ciphertext,
        });
        return Promise.resolve('ok' as const);
      },
      revoke: () => Promise.resolve('ok' as const),
      keys: () => Promise.resolve([]),
      recordKeyError: () => Promise.resolve(),
    };
    const probe = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const complete = vi
      .fn<() => Promise<UpstreamResult>>()
      .mockResolvedValue({ kind: 'ok', body: {}, usage: undefined });
    const service = createProviderConnections({
      repo,
      cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
      allowlist,
      probe,
      complete,
      newId: randomUUID,
      log: { warn: () => undefined },
    });
    return { service, probe, complete };
  }

  it('REQ-413: a connection on an allowlisted Messages base URL is probed and called with the Messages adapter', async () => {
    const { service, probe, complete } = connections();
    const created = await service.register(workspace, {
      provider: 'anthropic',
      baseUrl: base,
      models: ['messages-model'],
      apiKey,
    });
    const id = created?.id ?? '';
    await service.test(workspace, id);
    expect(probe).toHaveBeenCalledWith(base, apiKey, ['messages-model'], 'anthropic');
    await service.setEnabled(workspace, id, true);
    const resolved = await service.resolve(workspace, `${id}/messages-model`);
    await resolved?.call(call(CHAT));
    expect(complete).toHaveBeenCalledWith(base, apiKey, expect.anything(), 'anthropic');
  });

  it('REQ-413: a key the Messages provider refuses falls back once to the previous key', async () => {
    const { service, complete } = connections();
    const created = await service.register(workspace, {
      provider: 'anthropic',
      baseUrl: base,
      models: ['messages-model'],
      apiKey,
    });
    const id = created?.id ?? '';
    await service.setEnabled(workspace, id, true);
    const newKey = `sk-${randomUUID()}`;
    expect(await service.rotate(workspace, id, { apiKey: newKey })).toMatchObject({
      connectionId: id,
    });
    complete
      .mockResolvedValueOnce({ kind: 'failed', failure: 'rejected', status: 401, message: 'no' })
      .mockResolvedValueOnce({ kind: 'ok', body: {}, usage: undefined });
    const resolved = await service.resolve(workspace, `${id}/messages-model`);
    expect(await resolved?.call(call(CHAT, 5_000))).toMatchObject({ kind: 'ok' });
    expect(complete).toHaveBeenNthCalledWith(1, base, newKey, expect.anything(), 'anthropic');
    expect(complete).toHaveBeenNthCalledWith(2, base, apiKey, expect.anything(), 'anthropic');
  });

  it('REQ-413: the allowlist accepts only the two adapter families', () => {
    const entry = { provider: 'x', baseUrl: base, prices: allowlist[0]?.prices };
    expect(clients.ProviderAllowlist.safeParse([entry]).success).toBe(true);
    expect(clients.ProviderAllowlist.safeParse([{ ...entry, api: 'anthropic' }]).success).toBe(
      true,
    );
    expect(clients.ProviderAllowlist.safeParse([{ ...entry, api: 'gemini' }]).success).toBe(false);
  });
});
