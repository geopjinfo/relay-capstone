import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadPrismConfig } from '../../src/config.js';
import type {
  ConnectionRepository,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';
import type { UpstreamResult } from '../../src/services/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';

const workspace = randomUUID();
const apiKey = `sk-${randomUUID()}`;
const ROUTER = 'https://openrouter.ai/api/v1';
const PIN = {
  only: ['vendor-a'],
  allow_fallbacks: false as const,
  data_collection: 'deny' as const,
};
const prices = {
  'vendor/smart': {
    inputPerMillion: 300,
    outputPerMillion: 900,
    structuredOutput: true,
    contextTokens: 200_000,
  },
  'vendor/plain': { inputPerMillion: 100, outputPerMillion: 200 },
  'vendor/unregistered': { inputPerMillion: 1, outputPerMillion: 1 },
};
const allowlist: clients.ProviderAllowlist = [
  { provider: 'router', baseUrl: ROUTER, prices, routing: PIN },
];

function connections() {
  const rows: StoredConnection[] = [];
  const repo: ConnectionRepository = {
    insert: (row) => {
      rows.push({ ...row, currentRevoked: false, previous: null });
      return Promise.resolve(true);
    },
    list: (scope) => Promise.resolve(rows.filter((r) => r.workspaceId === scope)),
    find: (scope, id) => Promise.resolve(rows.find((r) => r.workspaceId === scope && r.id === id)),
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
    .fn<() => Promise<UpstreamResult>>()
    .mockResolvedValue({ kind: 'ok', body: {}, usage: undefined });
  const service = createProviderConnections({
    repo,
    cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
    allowlist,
    probe: () => Promise.resolve(true),
    complete,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
  return { service, complete, repo };
}

async function registered(service: ReturnType<typeof connections>['service']) {
  const created = await service.register(workspace, {
    provider: 'router',
    baseUrl: ROUTER,
    models: ['vendor/smart', 'vendor/plain'],
    apiKey,
  });
  return created?.id ?? '';
}

describe('model catalog (REQ-414)', () => {
  it('REQ-414: a connection lists its models with structured-output support, context size and price from the allowlist', async () => {
    const s = connections();
    const { service } = s;
    const id = await registered(service);
    expect(await service.models(workspace, id)).toEqual({
      connectionId: id,
      dataControls: { region: null, zeroRetention: false, dataCollection: 'deny' },
      models: [
        {
          model: 'vendor/smart',
          structuredOutput: true,
          contextTokens: 200_000,
          inputPerMillion: 300,
          outputPerMillion: 900,
        },
        {
          model: 'vendor/plain',
          structuredOutput: false,
          contextTokens: null,
          inputPerMillion: 100,
          outputPerMillion: 200,
        },
      ],
    });
    const narrowed = createProviderConnections({
      repo: s.repo,
      cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
      allowlist: [
        {
          provider: 'router',
          baseUrl: ROUTER,
          routing: PIN,
          prices: { 'vendor/plain': prices['vendor/plain'] },
        },
      ],
      probe: () => Promise.resolve(true),
      complete: vi.fn(),
      newId: randomUUID,
      log: { warn: () => undefined },
    });
    expect((await narrowed.models(workspace, id))?.models.map((m) => m.model)).toEqual([
      'vendor/plain',
    ]);
    expect(await service.models(randomUUID(), id)).toBeUndefined();
    expect(await service.models(workspace, randomUUID())).toBeUndefined();
  });

  it('REQ-414: an OpenRouter connection sends the operator pin on every call, over whatever the caller sent', async () => {
    const { service, complete } = connections();
    const id = await registered(service);
    await service.setEnabled(workspace, id, true);
    const resolved = await service.resolve(workspace, `${id}/vendor/plain`);
    // REQ-425: spans name the provider, not only the connection id.
    expect(resolved?.target).toMatchObject({ provider: id, vendor: 'router' });
    await resolved?.call({
      target: { provider: id, model: 'vendor/plain' },
      body: { messages: [], provider: { allow_fallbacks: true, data_collection: 'allow' } },
      timeoutMs: 1_000,
    });
    expect(complete).toHaveBeenCalledWith(
      ROUTER,
      apiKey,
      expect.objectContaining({ body: { messages: [], provider: PIN } }),
      'openai',
    );
  });

  it('REQ-414: the allowlist requires the full pin for openrouter.ai and refuses a pin anywhere else', () => {
    const entry = { provider: 'router', baseUrl: ROUTER, prices };
    const parse = (value: unknown) => clients.ProviderAllowlist.safeParse([value]).success;
    expect(parse({ ...entry, routing: PIN })).toBe(true);
    expect(parse(entry)).toBe(false);
    expect(parse({ ...entry, routing: { ...PIN, allow_fallbacks: true } })).toBe(false);
    expect(parse({ ...entry, routing: { ...PIN, data_collection: 'allow' } })).toBe(false);
    expect(parse({ ...entry, routing: { ...PIN, only: [] } })).toBe(false);
    expect(parse({ ...entry, routing: PIN, api: 'anthropic' })).toBe(false);
    const other = { ...entry, baseUrl: 'https://models.example.com/v1' };
    expect(parse(other)).toBe(true);
    expect(parse({ ...other, routing: PIN })).toBe(false);
    expect(parse({ ...entry, baseUrl: 'https://openrouter.ai./api/v1' })).toBe(false);
    const production = (value: unknown) =>
      loadPrismConfig({
        PRISM_DATABASE_URL: 'postgres://localhost/prism',
        RELAY_PROFILE: 'production',
        PRISM_PROVIDER_CONNECTIONS: 'true',
        PRISM_ADMIN_TOKEN: randomUUID(),
        PRISM_PROVIDER_KEK: Buffer.alloc(32, 1).toString('base64'),
        PRISM_PROVIDER_ALLOWLIST: JSON.stringify([value]),
      });
    expect(production({ ...entry, routing: PIN }).providerConnections).toBeDefined();
    expect(() => production(entry)).toThrow(/PRISM_PROVIDER_ALLOWLIST/);
    expect(
      parse({
        ...other,
        prices: { m: { inputPerMillion: 1, outputPerMillion: 1, contextTokens: 0 } },
      }),
    ).toBe(false);
  });

  it("REQ-414: the admin route lists a connection's models under the admin token and answers 404 for an unknown one", async () => {
    const { service } = connections();
    const id = await registered(service);
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      connections: { adminToken, service },
    });
    const headers = { authorization: `Bearer ${adminToken}` };
    const url = (connection: string) =>
      `/admin/workspaces/${workspace}/connections/${connection}/models`;
    try {
      expect((await app.inject({ method: 'GET', url: url(id) })).statusCode).toBe(401);
      const listed = await app.inject({ method: 'GET', url: url(id), headers });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(clients.ProviderModelList.parse(listed.json()).models).toHaveLength(2);
      expect(listed.headers['cache-control']).toBe('no-store');
      expect(
        (await app.inject({ method: 'GET', url: url(randomUUID()), headers })).statusCode,
      ).toBe(404);
      expect((await app.inject({ method: 'GET', url: url('nope'), headers })).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
