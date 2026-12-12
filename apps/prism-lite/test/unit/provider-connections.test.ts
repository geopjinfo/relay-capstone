import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createConnectionClient } from '../../src/clients/connection-client.js';
import { loadPrismConfig } from '../../src/config.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { ALIASES } from '../../src/domain/aliases.js';
import { PRICES } from '../../src/domain/prices.js';
import { createGatewayService, type ChatRequest } from '../../src/services/gateway-service.js';
import type { CaptureStore, UpstreamResult } from '../../src/domain/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import type {
  ConnectionRepository,
  NewConnection,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';
import {
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedUpstream,
  VKEY,
} from '../support/fakes.js';

const workspace = randomUUID();
const apiKey = randomUUID();
const input = {
  provider: 'example',
  baseUrl: 'https://models.example.com/v1',
  models: ['vendor/chat'],
  apiKey,
};
const prices = { 'vendor/chat': { inputPerMillion: 100, outputPerMillion: 200 } };
const origin = { provider: input.provider, baseUrl: input.baseUrl, prices };
const env = { PRISM_DATABASE_URL: 'postgres://localhost/prism' };

function fixture(allowlist = [origin]) {
  const rows: StoredConnection[] = [];
  const insert = vi.fn((row: NewConnection) => {
    rows.push({ ...row, currentRevoked: false, previous: null });
    return Promise.resolve(true);
  });
  const repo: ConnectionRepository = {
    insert,
    list: (scope) => Promise.resolve(rows.filter((row) => row.workspaceId === scope)),
    find: (scope, id) =>
      Promise.resolve(rows.find((row) => row.workspaceId === scope && row.id === id)),
    setEnabled: (scope, id, enabled) => {
      const index = rows.findIndex((row) => row.workspaceId === scope && row.id === id);
      const row = rows[index];
      if (row === undefined) return Promise.resolve(undefined);
      const updated = { ...row, enabled };
      rows[index] = updated;
      return Promise.resolve(updated);
    },
    rotate: () => Promise.resolve('ok' as const),
    revoke: () => Promise.resolve('ok' as const),
    keys: () => Promise.resolve([]),
    recordKeyError: () => Promise.resolve(),
  };
  const probe = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  const complete = vi.fn<() => Promise<UpstreamResult>>().mockResolvedValue({
    kind: 'ok',
    body: {},
    usage: undefined,
  });
  const cipher = clients.createLocalSecretCipher(Buffer.alloc(32, 9));
  const service = createProviderConnections({
    repo,
    cipher,
    allowlist,
    probe,
    complete,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
  return { service, repo, insert, rows, probe, complete, cipher };
}

function workspaceGateway(
  connections: ReturnType<typeof createProviderConnections>,
  model: string,
  meter = fakeMeter(),
  capture?: CaptureStore,
) {
  const requests = memoryLog();
  const gateway = createGatewayService(
    { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 100, holdGraceMs: 30_000 },
    {
      connections,
      meter,
      requests,
      ...(capture === undefined ? {} : { capture }),
      upstream: scriptedUpstream([]),
      log: pino({ level: 'silent' }),
      newId: randomUUID,
      now: () => 0,
      keys: fakeKeys({ [KEY]: { ...VKEY, workspaceId: workspace, allowedModels: [model] } }),
    },
  );
  const controller = createChatController(gateway);
  return {
    meter,
    requests,
    chat: (messages: ChatRequest['messages']) =>
      controller.completions({
        body: { model, messages },
        header: (name) => (name === 'authorization' ? `Bearer ${KEY}` : undefined),
      }),
  };
}

describe('provider connections', () => {
  it('REQ-411: configuration is off by default and scoped to production', () => {
    expect(loadPrismConfig(env).providerConnections).toBeUndefined();
    expect(() => loadPrismConfig({ ...env, PRISM_PROVIDER_CONNECTIONS: 'true' })).toThrow(
      /RELAY_PROFILE/,
    );
    expect(() =>
      loadPrismConfig({ ...env, RELAY_PROFILE: 'graded', PRISM_PROVIDER_CONNECTIONS: 'true' }),
    ).toThrow(/RELAY_PROFILE/);
    const production = {
      ...env,
      RELAY_PROFILE: 'production',
      PRISM_PROVIDER_CONNECTIONS: 'true',
      PRISM_ADMIN_TOKEN: randomUUID(),
      PRISM_PROVIDER_ALLOWLIST: JSON.stringify([origin]),
    };
    expect(() => loadPrismConfig(production)).toThrow(/PRISM_PROVIDER_KEK/);
    expect(
      loadPrismConfig({
        ...production,
        PRISM_PROVIDER_KEK: Buffer.alloc(32, 9).toString('base64'),
      }).providerConnections,
    ).toMatchObject({ allowlist: [origin] });
  });

  it('REQ-411: stores a secret reference and sealed credential and only returns a key hint', async () => {
    const { service, rows, insert } = fixture();
    await expect(
      service.register(workspace, { ...input, baseUrl: 'https://other.example.com/v1' }),
    ).resolves.toBeUndefined();
    await expect(
      service.register(workspace, { ...input, models: ['unpriced'] }),
    ).resolves.toBeUndefined();
    expect(insert).not.toHaveBeenCalled();
    const connection = await service.register(workspace, input);
    const fingerprint: unknown = expect.stringMatching(/^[a-f0-9]{64}$/);
    expect(connection).toMatchObject({
      provider: input.provider,
      baseUrl: input.baseUrl,
      models: input.models,
      enabled: false,
      keyLastFour: apiKey.slice(-4),
      keyFingerprint: fingerprint,
    });
    expect(rows[0]?.secretRef).toEqual(expect.any(String));
    expect(rows[0]?.ciphertext.includes(Buffer.from(apiKey))).toBe(false);
    expect(JSON.stringify(rows)).not.toContain(apiKey);
    expect(JSON.stringify(await service.list(workspace))).not.toContain(apiKey);
    expect(await service.list(randomUUID())).toEqual([]);
  });

  it('REQ-411: reports a full workspace using a safe registration error', async () => {
    const { service, insert } = fixture();
    insert.mockResolvedValueOnce(false);
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      connections: { adminToken, service },
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/admin/workspaces/${workspace}/connections`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: input,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'connection_limit' } });
      expect(response.body).not.toContain(apiKey);
    } finally {
      await app.close();
    }
  });

  it.each([
    [
      Object.assign(new Error('duplicate key'), {
        code: '23505',
        severity: 'ERROR',
        routine: '_bt_check_unique',
        detail: 'Key (id)=(secret-row) already exists.',
      }),
      '"sqlstate":"23505"',
    ],
    // A five-letter errno is not a SQLSTATE without the pg error shape around it.
    [Object.assign(new Error('write EPIPE secret-host'), { code: 'EPIPE' }), '"error":"Error"'],
    [
      Object.assign(new TypeError('connect ECONNREFUSED secret-host:5432'), {
        code: 'ECONNREFUSED',
      }),
      '"error":"TypeError"',
    ],
  ])(
    'REQ-411: a failed connection request logs a reason code, never the error text (%#)',
    async (err, reason) => {
      const { service, insert } = fixture();
      insert.mockRejectedValueOnce(err);
      const lines: string[] = [];
      const adminToken = randomUUID();
      const app = buildApp({
        logger: pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) }),
        chat: { completions: vi.fn() },
        connections: { adminToken, service },
      });
      try {
        const response = await app.inject({
          method: 'POST',
          url: `/admin/workspaces/${workspace}/connections`,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: input,
        });
        expect(response.statusCode).toBe(500);
        const failed = lines.filter((l) => l.includes('provider connection request failed'));
        expect(failed).toHaveLength(1);
        expect(failed[0]).toContain(reason);
        expect(lines.join('\n')).not.toMatch(/secret-row|secret-host|ECONNREFUSED|EPIPE/);
        expect(lines.join('\n')).not.toContain(apiKey);
      } finally {
        await app.close();
      }
    },
  );

  it('REQ-411: accepts provider-specific base paths and rejects query, fragment, and userinfo', () => {
    const valid = 'https://models.example.com/v1beta/openai/';
    expect(clients.ProviderConnectionInput.safeParse({ ...input, baseUrl: valid }).success).toBe(
      true,
    );
    for (const baseUrl of [
      `${input.baseUrl}?`,
      `${input.baseUrl}#`,
      'https://user@models.example.com/v1',
      'http://models.example.com/v1',
    ]) {
      expect(clients.ProviderConnectionInput.safeParse({ ...input, baseUrl }).success).toBe(false);
    }
  });

  it('REQ-411: probes only a saved connection in the current workspace and supports enable and disable', async () => {
    const { service, probe } = fixture();
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    expect(await service.test(randomUUID(), id)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(await service.test(workspace, id)).toEqual({ ok: true });
    expect(probe).toHaveBeenCalledWith(origin.baseUrl, apiKey, input.models, 'openai');
    expect(await service.setEnabled(randomUUID(), id, true)).toBeUndefined();
    expect(await service.setEnabled(workspace, id, true)).toMatchObject({ enabled: true });
    expect(await service.setEnabled(workspace, id, false)).toMatchObject({ enabled: false });
  });

  it('REQ-411: restricts management routes to the gateway admin token and hides malformed credential input', async () => {
    const { service, probe } = fixture();
    const lines: string[] = [];
    const logger = pino({}, { write: (line) => lines.push(line) });
    const adminToken = randomUUID();
    const app = buildApp({
      logger,
      chat: { completions: vi.fn() },
      connections: { adminToken, service },
    });
    const url = `/admin/workspaces/${workspace}/connections`;
    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
    try {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      const invalid = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: `{"apiKey":"${apiKey}"`,
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.body).not.toContain(apiKey);

      const registered = await app.inject({ method: 'POST', url, headers, payload: input });
      expect(registered.statusCode).toBe(200);
      expect(registered.body).not.toContain(apiKey);
      const connection = clients.ProviderConnection.parse(registered.json());
      const record = `${url}/${connection.id}`;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${record}/test`,
            headers: { authorization: headers.authorization },
          })
        ).json(),
      ).toEqual({ ok: true });
      expect(probe).toHaveBeenCalledOnce();
      const enabled = await app.inject({
        method: 'PUT',
        url: `${record}/enabled`,
        headers,
        payload: { enabled: true },
      });
      expect(enabled.json()).toEqual({ ...connection, enabled: true });
      expect((await app.inject({ method: 'GET', url, headers })).json()).toEqual([enabled.json()]);
      expect(lines.join('')).not.toContain(apiKey);
      expect(lines.join('')).not.toContain(adminToken);
    } finally {
      await app.close();
    }
  });

  it('REQ-411: resolves completion targets only for an enabled connection and registered model in its workspace', async () => {
    const { service, complete } = fixture();
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    const route = id + '/vendor/chat';
    expect(await service.resolve(workspace, route)).toBeUndefined();
    await service.setEnabled(workspace, id, true);
    expect(await service.resolve(randomUUID(), route)).toBeUndefined();
    expect(await service.resolve(workspace, id + '/other')).toBeUndefined();
    const selected = await service.resolve(workspace, route);
    expect(selected?.target).toMatchObject({ provider: id, model: 'vendor/chat' });
    await selected?.call({ body: {}, timeoutMs: 100, target: selected.target });
    expect(complete).toHaveBeenCalledWith(
      origin.baseUrl,
      apiKey,
      expect.objectContaining({ timeoutMs: 100 }),
      'openai',
    );
    await service.setEnabled(workspace, id, false);
    expect(await service.resolve(workspace, route)).toBeUndefined();
  });

  it('REQ-411: blocks loopback destinations even when a provider URL was allowlisted, logging the reason code', async () => {
    const warn = vi.fn();
    const client = createConnectionClient({
      timeoutMs: 250,
      maxResponseBytes: 1_024,
      signal: new AbortController().signal,
      log: { warn },
    });
    try {
      const target = await client.complete(
        'https://127.0.0.1/v1',
        apiKey,
        {
          target: { provider: 'example', model: 'chat' },
          body: {},
          timeoutMs: 250,
        },
        'openai',
      );
      expect(target).toMatchObject({ kind: 'failed', failure: 'unavailable' });
      expect(await client.probe('https://127.0.0.1/v1', apiKey, ['chat'], 'openai')).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        { reason: 'destination_blocked', api: 'openai' },
        'provider probe failed',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(apiKey);
    } finally {
      await client.close();
    }
  });

  it('REQ-411: a public model catalog cannot make a rejected credential pass the probe, and the status is logged', async () => {
    const exchange = vi.spyOn(clients, 'exchange').mockImplementation((req) =>
      Promise.resolve({
        status: req.method === 'GET' ? 200 : 401,
        headers: {},
        tooLarge: false,
        unparsedJson: false,
        body: req.method === 'GET' ? { data: [{ id: 'vendor/chat' }] } : { error: 'invalid key' },
      }),
    );
    const warn = vi.fn();
    const client = createConnectionClient({
      timeoutMs: 30_000,
      maxResponseBytes: 1_024,
      signal: new AbortController().signal,
      log: { warn },
    });
    try {
      expect(await client.probe(origin.baseUrl, apiKey, input.models, 'openai')).toBe(false);
      expect(exchange).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        { reason: 'status_401', api: 'openai' },
        'provider probe failed',
      );
    } finally {
      exchange.mockRestore();
      await client.close();
    }
  });

  const goodCompletion = { choices: [{ message: { content: 'pong' } }] };
  it.each([
    ['status_500', 'openai', { status: 500, tooLarge: true }],
    ['status_429', 'openai', { status: 429, unparsedJson: true }],
    ['status_503', 'openai', { status: 503, body: goodCompletion }],
    ['response_too_large', 'openai', { tooLarge: true, unparsedJson: true }],
    ['unparsed_json', 'openai', { unparsedJson: true }],
    ['unexpected_shape', 'openai', { body: { choices: [] } }],
    ['status_500', 'anthropic', { status: 500, tooLarge: true }],
  ] as const)(
    'REQ-411: the probe reports %s before any lesser reason (%s)',
    async (reason, api, answer) => {
      const exchange = vi.spyOn(clients, 'exchange').mockResolvedValue({
        status: 200,
        headers: {},
        tooLarge: false,
        unparsedJson: false,
        body: {},
        ...answer,
      });
      const warn = vi.fn();
      const client = createConnectionClient({
        timeoutMs: 30_000,
        maxResponseBytes: 1_024,
        signal: new AbortController().signal,
        log: { warn },
      });
      try {
        expect(await client.probe(origin.baseUrl, apiKey, input.models, api)).toBe(false);
        expect(warn).toHaveBeenCalledWith({ reason, api }, 'provider probe failed');
      } finally {
        exchange.mockRestore();
        await client.close();
      }
    },
  );

  it.each([
    ['upstream_timeout', Object.assign(new Error('timed out'), { code: 'upstream_timeout' })],
    [
      'upstream_network',
      Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'upstream_network' }),
    ],
    ['unknown', new Error('something else')],
    ['unknown', Object.assign(new Error('pool closed'), { code: 'pool_closed' })],
  ])('REQ-411: a probe that throws logs %s, never a silent false', async (reason, err) => {
    const exchange = vi.spyOn(clients, 'exchange').mockRejectedValue(err);
    const warn = vi.fn();
    const client = createConnectionClient({
      timeoutMs: 30_000,
      maxResponseBytes: 1_024,
      signal: new AbortController().signal,
      log: { warn },
    });
    try {
      expect(await client.probe(origin.baseUrl, apiKey, input.models, 'anthropic')).toBe(false);
      expect(warn).toHaveBeenCalledWith({ reason, api: 'anthropic' }, 'provider probe failed');
    } finally {
      exchange.mockRestore();
      await client.close();
    }
  });

  it('REQ-411: HTTP 200 errors and malformed completions fail without a charge', async () => {
    const { service, complete } = fixture();
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    await service.setEnabled(workspace, id, true);
    const provider = createConnectionClient({
      timeoutMs: 1_000,
      maxResponseBytes: 1_024,
      signal: new AbortController().signal,
      log: { warn: () => undefined },
    });
    complete.mockImplementation(() =>
      provider.complete(
        origin.baseUrl,
        apiKey,
        {
          target: { provider: id, model: input.models[0] ?? '' },
          body: {},
          timeoutMs: 100,
        },
        'openai',
      ),
    );
    const { requests, chat } = workspaceGateway(service, `${id}/vendor/chat`);
    const exchange = vi.spyOn(clients, 'exchange');
    try {
      for (const body of [
        { error: { message: 'quota exceeded' } },
        { error: { message: 'overloaded' }, choices: [{ message: { content: 'partial' } }] },
        { choices: [{ message: { content: 42 } }] },
        { choices: [] },
        {},
      ]) {
        exchange.mockResolvedValueOnce({
          status: 200,
          headers: {},
          tooLarge: false,
          unparsedJson: false,
          body,
        });
        expect((await chat([{ role: 'user', content: 'hello' }])).status).toBe(502);
        expect(requests.rows.at(-1)).toMatchObject({ costMicros: 0n, chargedMicros: 0n });
      }
    } finally {
      exchange.mockRestore();
      await provider.close();
    }
  });

  it('REQ-411: reserves UTF-8 text and chat framing before calling the provider, then logs full usage', async () => {
    const unitPrice = { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 };
    const { service, complete } = fixture([{ ...origin, prices: { 'vendor/chat': unitPrice } }]);
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    await service.setEnabled(workspace, id, true);
    const selector = `${id}/vendor/chat`;
    const messages = [
      { role: 'user', content: '🙂🙂' },
      { role: 'assistant', content: '' },
    ];
    const blocked = workspaceGateway(service, selector, fakeMeter('budget_exhausted'));
    expect((await blocked.chat(messages.slice(0, 1))).status).toBe(402);
    expect((await blocked.chat(messages)).status).toBe(402);
    expect(blocked.meter.admits[0]?.holdMicros).toBeGreaterThan(108n);
    expect(blocked.meter.admits[1]?.holdMicros).toBeGreaterThan(
      blocked.meter.admits[0]?.holdMicros ?? 0n,
    );
    expect(complete).not.toHaveBeenCalled();

    const { chat, meter, requests } = workspaceGateway(service, selector);
    complete.mockResolvedValueOnce({
      kind: 'ok',
      body: {},
      usage: { prompt: 500, completion: 25 },
    });
    expect((await chat(messages)).status).toBe(200);
    expect(meter.admits[0]?.holdMicros).toBeLessThan(525n);
    expect(meter.settles[0]?.actualMicros).toBe(525n);
    expect(requests.rows.at(-1)).toMatchObject({ costMicros: 525n, chargedMicros: 525n });
  });

  it("REQ-411: a connection call is captured only under its own workspace's switch", async () => {
    const { service } = fixture();
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    await service.setEnabled(workspace, id, true);
    const selector = `${id}/vendor/chat`;
    const run = async (onFor: string) => {
      const write = vi.fn<CaptureStore['write']>().mockResolvedValue(undefined);
      const settings = vi.fn<CaptureStore['settings']>((ws) =>
        Promise.resolve({ enabled: ws === onFor, retentionDays: 7 }),
      );
      const capture: CaptureStore = { settings, write, purge: () => Promise.resolve(0) };
      const { chat, requests } = workspaceGateway(service, selector, fakeMeter(), capture);
      expect((await chat([{ role: 'user', content: 'private to this workspace' }])).status).toBe(
        200,
      );
      expect(requests.rows.at(-1)).toMatchObject({ workspaceId: workspace });
      expect(settings.mock.calls).toEqual([[workspace]]);
      return write;
    };
    // The default workspace's switch says nothing about this workspace's calls (REQ-424 part five).
    expect(await run('ws_default')).not.toHaveBeenCalled();
    expect(await run(workspace)).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: workspace }),
    );
  });

  it('REQ-411: sends credentials only to the guarded upstream and rejects a completion that echoes them', async () => {
    const key = 'test-"' + randomUUID();
    const exchange = vi.spyOn(clients, 'exchange');
    const client = createConnectionClient({
      timeoutMs: 30_000,
      maxResponseBytes: 1_024,
      signal: new AbortController().signal,
      log: { warn: () => undefined },
    });
    const response = { status: 200, headers: {}, tooLarge: false, unparsedJson: false };
    const completion = {
      target: { provider: 'example', model: 'vendor/chat' },
      body: {},
      timeoutMs: 100,
    };
    const dispatcher: unknown = expect.anything();
    try {
      exchange.mockResolvedValueOnce({
        ...response,
        body: { choices: [{ message: { content: 'ok' } }] },
      });
      expect(await client.probe(`${origin.baseUrl}/`, key, ['vendor/chat'], 'openai')).toBe(true);
      expect(exchange).toHaveBeenLastCalledWith(
        {
          method: 'POST',
          url: `${origin.baseUrl}/chat/completions`,
          json: {
            model: 'vendor/chat',
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 1,
            stream: false,
          },
          headers: { authorization: `Bearer ${key}` },
        },
        expect.objectContaining({
          timeoutMs: 3_000,
          maxResponseBytes: 1_024,
          dispatcher,
        }),
      );

      const answer = { choices: [{ message: { content: 'hello' } }] };
      exchange.mockResolvedValueOnce({ ...response, body: answer });
      expect(await client.complete(origin.baseUrl, key, completion, 'openai')).toMatchObject({
        kind: 'ok',
        body: answer,
      });
      expect(exchange).toHaveBeenLastCalledWith(
        {
          method: 'POST',
          url: `${origin.baseUrl}/chat/completions`,
          headers: { authorization: `Bearer ${key}` },
          json: { model: 'vendor/chat' },
        },
        expect.objectContaining({ timeoutMs: 100, dispatcher }),
      );

      const encoded = JSON.stringify({ answer: key }).replace('test-', '\\u0074est-');
      exchange.mockResolvedValueOnce({ ...response, body: encoded });
      expect(await client.complete(origin.baseUrl, key, completion, 'openai')).toEqual({
        kind: 'failed',
        failure: 'unavailable',
        status: 200,
        message: 'unsafe upstream response',
      });
    } finally {
      exchange.mockRestore();
      await client.close();
    }
  });

  it('REQ-411: rechecks configured model prices before testing or routing saved connections', async () => {
    const { service, probe, complete, cipher, repo } = fixture();
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    await service.setEnabled(workspace, id, true);
    const configured = createProviderConnections({
      repo,
      cipher,
      probe,
      complete,
      newId: randomUUID,
      log: { warn: () => undefined },
      allowlist: [{ ...origin, prices: { other: prices['vendor/chat'] } }],
    });
    expect(await configured.test(workspace, id)).toEqual({ ok: false });
    expect(await configured.resolve(workspace, `${id}/vendor/chat`)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('REQ-411: the chat route meters a workspace connection and keeps unscoped aliases available', async () => {
    const { service, complete } = fixture();
    complete.mockResolvedValueOnce({
      kind: 'ok',
      body: {},
      usage: { prompt: 1_000, completion: 500 },
    });
    const connection = await service.register(workspace, input);
    const id = connection?.id ?? '';
    const selector = `${id}/vendor/chat`;
    const meter = fakeMeter();
    const requests = memoryLog();
    const upstream = scriptedUpstream([ok()]);
    const logger = pino({ level: 'silent' });
    const gateway = createGatewayService(
      {
        attemptTimeoutMs: 1_000,
        minAttemptMs: 100,
        defaultMaxTokens: 100,
        holdGraceMs: 30_000,
      },
      {
        connections: service,
        catalog: {
          routes: ALIASES,
          prices: {
            ...PRICES,
            'vendor/chat': { inputPerMillion: 900_000n, outputPerMillion: 900_000n },
          },
        },
        meter,
        requests,
        upstream,
        log: logger,
        newId: randomUUID,
        now: () => 0,
        keys: fakeKeys({
          [KEY]: { ...VKEY, workspaceId: workspace, allowedModels: [selector, 'fast'] },
          other: { ...VKEY, workspaceId: randomUUID(), allowedModels: [selector] },
          legacy: VKEY,
        }),
      },
    );
    const app = buildApp({ logger, chat: createChatController(gateway) });
    await app.ready();
    const chat = (key: string, model: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${key}` },
        payload: { model, messages: [{ role: 'user', content: 'hello' }] },
      });
    try {
      expect((await chat(KEY, selector)).statusCode).toBe(403);
      await service.setEnabled(workspace, id, true);
      expect((await chat('other', selector)).statusCode).toBe(403);
      expect((await chat(KEY, 'fast')).statusCode).toBe(403);
      expect((await chat(KEY, selector)).statusCode).toBe(200);
      expect(complete).toHaveBeenCalledOnce();
      expect(meter.admits[0]?.holdMicros).toBe(1n);
      expect(meter.settles[0]?.actualMicros).toBe(1n);
      expect(requests.rows.at(-1)).toMatchObject({
        workspaceId: workspace,
        provider: id,
        model: 'vendor/chat',
      });
      await service.setEnabled(workspace, id, false);
      expect((await chat(KEY, selector)).statusCode).toBe(403);
      expect((await chat('legacy', 'fast')).statusCode).toBe(200);
      expect(upstream.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
