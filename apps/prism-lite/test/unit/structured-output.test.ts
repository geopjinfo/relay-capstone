import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type {
  ConnectionRepository,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import type { UpstreamCall, UpstreamResult } from '../../src/services/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import { fakeKeys, fakeMeter, KEY, memoryLog, scriptedUpstream, VKEY } from '../support/fakes.js';

const workspace = randomUUID();
const BASE = 'https://models.example.com/v1';
const allowlist: clients.ProviderAllowlist = [
  {
    provider: 'example',
    baseUrl: BASE,
    prices: {
      'vendor/smart': {
        inputPerMillion: 1_000_000,
        outputPerMillion: 1_000_000,
        structuredOutput: true,
      },
      'vendor/plain': { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 },
    },
  },
];
const FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'triage',
    strict: true,
    schema: {
      type: 'object',
      properties: { label: { enum: ['refund', 'other'] } },
      required: ['label'],
      additionalProperties: false,
    },
  },
};
const messages = [{ role: 'user', content: 'refund please' }];
const completion: UpstreamResult = {
  kind: 'ok',
  body: { choices: [{ message: { role: 'assistant', content: '{"label":"refund"}' } }] },
  usage: { prompt: 10, completion: 5 },
};

async function setup() {
  const rows: StoredConnection[] = [];
  const repo: ConnectionRepository = {
    insert: (row) => {
      rows.push({ ...row, currentRevoked: false, previous: null });
      return Promise.resolve(true);
    },
    list: () => Promise.resolve(rows),
    find: (_scope, id) => Promise.resolve(rows.find((r) => r.id === id)),
    setEnabled: (_scope, id, enabled) => {
      const row = rows.find((r) => r.id === id);
      if (row === undefined) return Promise.resolve(undefined);
      Object.assign(row, { enabled });
      return Promise.resolve(row);
    },
    rotate: () => Promise.resolve('ok' as const),
    revoke: () => Promise.resolve('ok' as const),
    keys: () => Promise.resolve([]),
    recordKeyError: () => Promise.resolve(),
  };
  const complete = vi
    .fn<(b: string, k: string, call: UpstreamCall) => Promise<UpstreamResult>>()
    .mockResolvedValue(completion);
  const connections = createProviderConnections({
    repo,
    cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
    allowlist,
    probe: () => Promise.resolve(true),
    complete,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
  const created = await connections.register(workspace, {
    provider: 'example',
    baseUrl: BASE,
    models: ['vendor/smart', 'vendor/plain'],
    apiKey: `sk-${randomUUID()}`,
  });
  const id = created?.id ?? '';
  await connections.setEnabled(workspace, id, true);
  const smart = `${id}/vendor/smart`;
  const plain = `${id}/vendor/plain`;
  const meter = fakeMeter();
  const gateway = createGatewayService(
    { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 100, holdGraceMs: 30_000 },
    {
      connections,
      meter,
      requests: memoryLog(),
      upstream: scriptedUpstream([]),
      log: pino({ level: 'silent' }),
      newId: randomUUID,
      now: () => 0,
      keys: fakeKeys({ [KEY]: { ...VKEY, workspaceId: workspace, allowedModels: [smart, plain] } }),
    },
  );
  const controller = createChatController(gateway);
  const chat = (body: Record<string, unknown>) =>
    controller.completions({
      body,
      header: (name) => (name === 'authorization' ? `Bearer ${KEY}` : undefined),
    });
  return { chat, complete, meter, smart, plain };
}

// JSON.parse makes __proto__ an own key, as a request body parser does.
const protoSchema: unknown = JSON.parse('{"__proto__":{"x":1},"type":"object"}');
const deep = (n: number): Record<string, unknown> => (n === 0 ? {} : { items: deep(n - 1) });

describe('structured output (REQ-414 part two)', () => {
  it('REQ-414: a json_schema request reaches a model marked for structured output, schema intact', async () => {
    const s = await setup();
    const reply = await s.chat({ model: s.smart, messages, response_format: FORMAT });
    expect(reply.status).toBe(200);
    expect(s.complete).toHaveBeenCalledOnce();
    expect(s.complete.mock.calls[0]?.[2].body).toMatchObject({ response_format: FORMAT });
  });

  it('REQ-414: a json_schema request to a model without structured output is a 400 before any hold or call', async () => {
    const s = await setup();
    const reply = await s.chat({ model: s.plain, messages, response_format: FORMAT });
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.body)).toContain('does not support structured output');
    expect(s.complete).not.toHaveBeenCalled();
    expect(s.meter.admits).toHaveLength(0);
  });

  it('REQ-414: the hold counts the schema as prompt tokens', async () => {
    const plain = await setup();
    await plain.chat({ model: plain.smart, messages });
    const schema = await setup();
    await schema.chat({ model: schema.smart, messages, response_format: FORMAT });
    const without = plain.meter.admits[0]?.holdMicros ?? 0n;
    const withSchema = schema.meter.admits[0]?.holdMicros ?? 0n;
    // One token per byte at one dollar per million tokens: a micro-dollar per byte, plus framing.
    expect(withSchema - without).toBeGreaterThanOrEqual(
      BigInt(Buffer.byteLength(JSON.stringify(FORMAT))),
    );
  });

  it('REQ-414: only a bounded json_schema response format is accepted', async () => {
    const s = await setup();
    const big = {
      ...FORMAT,
      json_schema: { ...FORMAT.json_schema, schema: { description: 'x'.repeat(20_000) } },
    };
    for (const response_format of [
      { type: 'json_object' },
      { type: 'json_schema', json_schema: { name: 'bad name!', schema: {} } },
      { type: 'json_schema', json_schema: { name: 'n' } },
      big,
      {
        ...FORMAT,
        json_schema: {
          name: 'n',
          schema: protoSchema,
        },
      },
      { ...FORMAT, json_schema: { name: 'n', schema: { constructor: {} } } },
      { ...FORMAT, json_schema: { name: 'n', schema: deep(40) } },
    ]) {
      const reply = await s.chat({ model: s.smart, messages, response_format });
      expect(reply.status, JSON.stringify(response_format).slice(0, 60)).toBe(400);
    }
    expect(s.complete).not.toHaveBeenCalled();
  });

  it('REQ-414: a built-in alias never takes a json_schema request, before any hold or call', async () => {
    const meter = fakeMeter();
    const upstream = scriptedUpstream([completion]);
    const gateway = createGatewayService(
      { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 100, holdGraceMs: 30_000 },
      {
        meter,
        requests: memoryLog(),
        upstream,
        log: pino({ level: 'silent' }),
        newId: randomUUID,
        now: () => 0,
        keys: fakeKeys(),
      },
    );
    const reply = await createChatController(gateway).completions({
      body: { model: 'fast', messages, response_format: FORMAT },
      header: (name) => (name === 'authorization' ? `Bearer ${KEY}` : undefined),
    });
    expect(reply.status).toBe(400);
    expect(meter.admits).toHaveLength(0);
    expect(upstream.calls).toHaveLength(0);
  });
});
