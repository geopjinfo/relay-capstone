import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANTHROPIC_VERSION } from '../../src/clients/anthropic-messages.js';
import { createConnectionClient } from '../../src/clients/connection-client.js';
import type { ProviderApi, UpstreamCall } from '../../src/domain/upstream.js';

// REQ-427 part two, D-1647: one table of provider answers, run over the wire against both adapter
// families, so each maps the same answer to the same result. A family that drifts from the other
// fails here by case name, not in a drill.

const apiKey = `sk-${randomUUID()}`;
const MAX_BYTES = 4_096;
// Long enough that a busy CI lane never turns a success into a timeout.
const TIMEOUT_MS = 1_000;
const ANSWER = '{"label":"refund"}';
const SCHEMA = {
  type: 'object',
  properties: { label: { enum: ['refund', 'other'] } },
  required: ['label'],
  additionalProperties: false,
};

interface Reply {
  readonly status: number;
  /** Sent as is; an object is sent as JSON. */
  readonly body: string | Readonly<Record<string, unknown>>;
  readonly delayMs?: number;
}

/** A successful answer in each family's own shape, with the same text and token counts. */
const SUCCESS: Record<ProviderApi, Reply> = {
  openai: {
    status: 200,
    body: {
      id: 'cmpl-1',
      object: 'chat.completion',
      choices: [
        { index: 0, message: { role: 'assistant', content: ANSWER }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 40, completion_tokens: 7, total_tokens: 47 },
    },
  },
  anthropic: {
    status: 200,
    body: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'chat-model',
      content: [{ type: 'text', text: ANSWER }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 40, output_tokens: 7 },
    },
  },
};
/** Each family's answer that repeats the caller's key. */
const ECHO: Record<ProviderApi, Reply> = {
  openai: {
    status: 200,
    body: { choices: [{ message: { role: 'assistant', content: `key ${apiKey}` } }] },
  },
  anthropic: {
    status: 200,
    body: {
      id: 'msg_2',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: `key ${apiKey}` }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
};

const FAILURES: readonly {
  readonly name: string;
  readonly reply: (api: ProviderApi) => Reply;
  readonly failure: string;
  /** The status the result carries; 0 when no answer arrived. */
  readonly status: number;
}[] = [
  {
    name: '401',
    reply: () => ({ status: 401, body: { error: 'bad key' } }),
    failure: 'rejected',
    status: 401,
  },
  {
    name: '403',
    reply: () => ({ status: 403, body: { error: 'forbidden' } }),
    failure: 'rejected',
    status: 403,
  },
  {
    name: '429',
    reply: () => ({ status: 429, body: { error: 'slow down' } }),
    failure: 'rate_limited',
    status: 429,
  },
  {
    name: '500',
    reply: () => ({ status: 500, body: { error: 'boom' } }),
    failure: 'unavailable',
    status: 500,
  },
  {
    name: '503',
    reply: () => ({ status: 503, body: 'service unavailable' }),
    failure: 'unavailable',
    status: 503,
  },
  {
    name: 'timeout',
    // Never answers within the test, so only the client's own timeout ends the call.
    reply: (api) => ({ ...SUCCESS[api], delayMs: 60_000 }),
    failure: 'timeout',
    status: 0,
  },
  {
    name: 'oversize body',
    // A valid success made too big, so only the size cap can fail it.
    reply: (api) => {
      const { body } = SUCCESS[api];
      return {
        status: 200,
        body: typeof body === 'string' ? body : { ...body, padding: 'x'.repeat(MAX_BYTES * 2) },
      };
    },
    failure: 'unavailable',
    status: 200,
  },
  {
    name: 'non-JSON body',
    reply: () => ({ status: 200, body: 'not json at all' }),
    failure: 'unavailable',
    status: 200,
  },
  {
    name: 'JSON that is no completion',
    reply: () => ({ status: 200, body: { result: 'nope' } }),
    failure: 'unavailable',
    status: 200,
  },
  {
    name: 'answer that repeats the key',
    reply: (api) => ECHO[api],
    failure: 'unavailable',
    status: 200,
  },
];

interface Received {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

let server: Server;
let baseUrl: string;
let allow: string;
let next: Reply = SUCCESS.openai;
const received: Received[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      received.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(text) });
      const reply = next;
      const send = () => {
        if (res.destroyed) return;
        const isText = typeof reply.body === 'string';
        res
          .writeHead(reply.status, {
            'content-type': isText ? 'text/plain' : 'application/json',
          })
          .end(isText ? reply.body : JSON.stringify(reply.body));
      };
      if (reply.delayMs === undefined) send();
      else setTimeout(send, reply.delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  allow = `127.0.0.1:${String(addr.port)}`;
  baseUrl = `http://${allow}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

const call = (body: Readonly<Record<string, unknown>>): UpstreamCall => ({
  target: { provider: 'conn', model: 'chat-model' },
  body,
  timeoutMs: TIMEOUT_MS,
});
const CHAT = { messages: [{ role: 'user', content: 'I want my money back' }] };

async function withClient<T>(
  run: (client: ReturnType<typeof createConnectionClient>) => Promise<T>,
): Promise<T> {
  const client = createConnectionClient({
    timeoutMs: TIMEOUT_MS,
    maxResponseBytes: MAX_BYTES,
    allow: [allow],
    signal: new AbortController().signal,
    log: { warn: () => undefined },
  });
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

describe.each(['openai', 'anthropic'] as const)('adapter contract, %s family (REQ-427)', (api) => {
  it('REQ-427: a success maps to one completion shape with the same text and usage', async () => {
    next = SUCCESS[api];
    const result = await withClient((c) => c.complete(baseUrl, apiKey, call(CHAT), api));
    expect(result).toMatchObject({
      kind: 'ok',
      body: { choices: [{ message: { content: ANSWER } }] },
      usage: { prompt: 40, completion: 7 },
    });
  });

  it.each(FAILURES)(
    'REQ-427: $name maps to the same failure',
    async ({ reply, failure, status }) => {
      next = reply(api);
      const result = await withClient((c) => c.complete(baseUrl, apiKey, call(CHAT), api));
      expect(result).toMatchObject({ kind: 'failed', failure, status });
      // No failure carries the key back up, whatever the provider sent.
      expect(JSON.stringify(result)).not.toContain(apiKey);
    },
  );

  it('REQ-427: a structured-output request reaches the provider in its native form, with the key in its native header', async () => {
    next = SUCCESS[api];
    received.length = 0;
    const result = await withClient((c) =>
      c.complete(
        baseUrl,
        apiKey,
        call({
          ...CHAT,
          response_format: { type: 'json_schema', json_schema: { name: 'triage', schema: SCHEMA } },
        }),
        api,
      ),
    );
    expect(result).toMatchObject({ kind: 'ok' });
    expect(received).toHaveLength(1);
    const [sent] = received;
    if (api === 'openai') {
      expect(sent).toMatchObject({
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${apiKey}` },
        body: {
          model: 'chat-model',
          response_format: { type: 'json_schema', json_schema: { schema: SCHEMA } },
        },
      });
    } else {
      expect(sent).toMatchObject({
        url: '/v1/messages',
        headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
        body: {
          model: 'chat-model',
          output_config: { format: { type: 'json_schema', schema: SCHEMA } },
        },
      });
      expect(sent?.headers.authorization).toBeUndefined();
    }
  });

  it('REQ-427: the probe passes on a success and fails on a refused key', async () => {
    next = SUCCESS[api];
    expect(await withClient((c) => c.probe(baseUrl, apiKey, ['chat-model'], api))).toBe(true);
    next = { status: 401, body: { error: 'bad key' } };
    expect(await withClient((c) => c.probe(baseUrl, apiKey, ['chat-model'], api))).toBe(false);
  });
});
