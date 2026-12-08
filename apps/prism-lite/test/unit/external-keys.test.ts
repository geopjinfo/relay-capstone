import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { ConfigError, loadPrismConfig } from '../../src/config.js';
import { createExternalKeyController } from '../../src/controllers/external-key-controller.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { EXTERNAL_KEY_POLICY, hashKey, type VirtualKey } from '../../src/domain/keys.js';
import type {
  ExternalKeyRepository,
  ExternalKeyView,
  NewExternalKey,
} from '../../src/domain/ports.js';
import { createExternalKeys, MAX_ACTIVE_EXTERNAL_KEYS } from '../../src/services/external-keys.js';
import { createGatewayService, type ChatRequest } from '../../src/services/gateway-service.js';
import { fakeKeys, fakeMeter, memoryLog, ok, scriptedUpstream } from '../support/fakes.js';

const silent = pino({ level: 'silent' });
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const TOKEN = 'admin-token-0123456789abcdef0123456789';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const WS = 'ws_acme';
const ROUTE = '0b3f8a52-2c1e-4c55-9a1d-3a8f2f0c9d11/chat';

function memoryRepo(): ExternalKeyRepository & { readonly rows: NewExternalKey[] } {
  const rows: NewExternalKey[] = [];
  const revoked = new Map<string, string>();
  const view = (k: NewExternalKey): ExternalKeyView => ({
    id: k.id,
    label: k.label,
    routes: k.routes,
    rpmLimit: k.rpmLimit,
    monthlyBudgetMicros: k.monthlyBudgetMicros,
    spentMicros: 0n,
    createdAt: '2026-12-08T00:00:00.000Z',
    revokedAt: revoked.get(k.id) ?? null,
  });
  return {
    rows,
    insert(key) {
      const active = rows.filter((r) => r.workspaceId === key.workspaceId && !revoked.has(r.id));
      if (active.length >= MAX_ACTIVE_EXTERNAL_KEYS) return Promise.resolve('key_limit');
      rows.push(key);
      return Promise.resolve(view(key));
    },
    list: (ws) => Promise.resolve(rows.filter((r) => r.workspaceId === ws).map(view)),
    revoke(ws, id) {
      const row = rows.find((r) => r.workspaceId === ws && r.id === id);
      if (row === undefined) return Promise.resolve(undefined);
      if (!revoked.has(id)) revoked.set(id, '2026-12-08T01:00:00.000Z');
      return Promise.resolve(view(row));
    },
  };
}

function setup(routes: readonly string[] = [ROUTE]) {
  const repo = memoryRepo();
  let n = 0;
  const service = createExternalKeys({
    repo,
    routeExists: (ws, route) => Promise.resolve(ws === WS && routes.includes(route)),
    newId: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  });
  const chat = createChatController({ chat: () => Promise.reject(new Error('unused')) });
  const app = buildApp({
    logger: silent,
    chat,
    externalKeys: { adminToken: TOKEN, controller: createExternalKeyController(service) },
  });
  apps.push(app);
  return { app, repo, service };
}

const body = (over: Record<string, unknown> = {}) => ({
  label: 'Billing app',
  routes: [ROUTE],
  rpm_limit: 30,
  monthly_budget_micros: '2500000',
  ...over,
});

describe('external gateway keys (REQ-423)', () => {
  it('REQ-423: config keeps them off by default and refuses them outside production with provider connections', () => {
    const env = { PRISM_DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay' };
    expect(loadPrismConfig(env).externalKeys).toBe(false);
    expect(() => loadPrismConfig({ ...env, PRISM_EXTERNAL_KEYS: 'true' })).toThrow(ConfigError);
    expect(() =>
      loadPrismConfig({ ...env, RELAY_PROFILE: 'graded', PRISM_EXTERNAL_KEYS: 'true' }),
    ).toThrow(/RELAY_PROFILE/);
    const production = {
      ...env,
      RELAY_PROFILE: 'production',
      PRISM_PROVIDER_CONNECTIONS: 'true',
      PRISM_ADMIN_TOKEN: randomUUID(),
      PRISM_PROVIDER_ALLOWLIST: JSON.stringify([
        {
          provider: 'example',
          baseUrl: 'https://models.example.com/v1',
          prices: { chat: { inputPerMillion: 1, outputPerMillion: 2 } },
        },
      ]),
      PRISM_PROVIDER_KEK: Buffer.alloc(32, 9).toString('base64'),
    };
    expect(loadPrismConfig({ ...production, PRISM_EXTERNAL_KEYS: 'true' }).externalKeys).toBe(true);
    expect(() =>
      loadPrismConfig({
        ...production,
        PRISM_PROVIDER_CONNECTIONS: 'false',
        PRISM_EXTERNAL_KEYS: 'true',
      }),
    ).toThrow(/PRISM_EXTERNAL_KEYS/);
  });

  it('REQ-423: a failed mint is a 500 that logs only the SQLSTATE, never the row', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) });
    const hash = 'f'.repeat(64);
    const service = createExternalKeys({
      repo: {
        insert: () =>
          Promise.reject(
            Object.assign(new Error(`new row violates check: (ext_1, ${hash})`), {
              code: '23514',
              detail: `Failing row contains (ext_1, ${hash}).`,
            }),
          ),
        list: () => Promise.resolve([]),
        revoke: () => Promise.resolve(undefined),
      },
      routeExists: () => Promise.resolve(true),
      newId: randomUUID,
    });
    const chat = createChatController({ chat: () => Promise.reject(new Error('unused')) });
    const app = buildApp({
      logger,
      chat,
      externalKeys: { adminToken: TOKEN, controller: createExternalKeyController(service) },
    });
    apps.push(app);
    const res = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body(),
    });
    expect(res.statusCode).toBe(500);
    const failed = lines.filter((l) => l.includes('gateway key request failed'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('"sqlstate":"23514"');
    expect(lines.join('\n')).not.toMatch(new RegExp(`${hash}|Failing row|prism_`));
  });

  it('REQ-423: a failed mint outside Postgres logs its error class, never its message', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) });
    const service = createExternalKeys({
      repo: {
        insert: () =>
          Promise.reject(
            Object.assign(new TypeError('connect ECONNREFUSED secret-host:5432'), {
              code: 'ECONNREFUSED',
            }),
          ),
        list: () => Promise.resolve([]),
        revoke: () => Promise.resolve(undefined),
      },
      routeExists: () => Promise.resolve(true),
      newId: randomUUID,
    });
    const chat = createChatController({ chat: () => Promise.reject(new Error('unused')) });
    const app = buildApp({
      logger,
      chat,
      externalKeys: { adminToken: TOKEN, controller: createExternalKeyController(service) },
    });
    apps.push(app);
    const res = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body(),
    });
    expect(res.statusCode).toBe(500);
    const failed = lines.filter((l) => l.includes('gateway key request failed'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('"error":"TypeError"');
    expect(lines.join('\n')).not.toMatch(/secret-host|ECONNREFUSED/);
  });

  it('REQ-423: no gateway-key route exists unless the flag wired the service', async () => {
    const chat = createChatController({ chat: () => Promise.reject(new Error('unused')) });
    const app = buildApp({ logger: silent, chat });
    apps.push(app);
    const res = await app.inject({
      method: 'GET',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(404);
  });

  it('REQ-423: every route needs the admin token', async () => {
    const { app } = setup();
    for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/workspaces/${WS}/gateway-keys`,
        headers,
        payload: body(),
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('REQ-423: a mint returns the prism_ key once and stores only its hash', async () => {
    const { app, repo } = setup();
    const res = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body(),
    });
    expect(res.statusCode).toBe(201);
    const minted = z(res.json());
    expect(minted['key']).toMatch(/^prism_[A-Za-z0-9_-]{43}$/);
    expect(minted).toMatchObject({
      label: 'Billing app',
      routes: [ROUTE],
      rpm_limit: 30,
      monthly_budget_micros: '2500000',
      spent_this_month_micros: '0',
      revoked_at: null,
    });
    expect(repo.rows[0]?.keyHash).toBe(hashKey(String(minted['key'])));
    expect(repo.rows.map((r) => [r.id, r.keyHash, r.label]).flat()).not.toContain(
      String(minted['key']),
    );

    const list = await app.inject({
      method: 'GET',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
    });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(String(minted['key']));
    expect(list.body).not.toContain(repo.rows[0]?.keyHash ?? 'none');
    expect(z(list.json())['keys']).toHaveLength(1);
  });

  it.each([
    ['no routes', { routes: [] }],
    ['a repeated route', { routes: [ROUTE, ROUTE] }],
    ['a route with no connection part', { routes: ['chat'] }],
    ['a zero rate', { rpm_limit: 0 }],
    ['a numeric budget', { monthly_budget_micros: 5 }],
    ['a negative budget', { monthly_budget_micros: '-1' }],
    ['a budget over a million dollars', { monthly_budget_micros: '1000000000001' }],
    ['an empty label', { label: '  ' }],
    ['a NUL in the label', { label: 'a\u0000b' }],
    ['a newline in the label', { label: 'billing\napp' }],
    ['a bell in the label', { label: 'billing\u0007' }],
    ['a DEL in the label', { label: 'billing\u007f' }],
    ['an unknown field', { stream: true }],
  ])('REQ-423: a mint with %s is a 400 and stores nothing', async (_name, over) => {
    const { app, repo } = setup();
    const res = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body(over),
    });
    expect(res.statusCode).toBe(400);
    expect(repo.rows).toHaveLength(0);
  });

  it("REQ-423: a key is scoped to routes the workspace's connections serve", async () => {
    const { app, repo } = setup();
    const other = 'ffffffff-2c1e-4c55-9a1d-3a8f2f0c9d11/chat';
    const res = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body({ routes: [ROUTE, other] }),
    });
    expect(res.statusCode).toBe(400);
    expect(z(res.json())['error']).toMatchObject({ code: 'unknown_route' });
    const elsewhere = await app.inject({
      method: 'POST',
      url: '/admin/workspaces/ws_other/gateway-keys',
      headers: AUTH,
      payload: body(),
    });
    expect(elsewhere.statusCode).toBe(400);
    expect(repo.rows).toHaveLength(0);
  });

  it('REQ-423: a workspace holds at most the active limit, and a revoked key frees a place', async () => {
    const { app, service } = setup();
    for (let i = 0; i < MAX_ACTIVE_EXTERNAL_KEYS; i += 1) {
      const out = await service.mint(WS, {
        label: `k${String(i)}`,
        routes: [ROUTE],
        rpm_limit: 1,
        monthly_budget_micros: 0n,
      });
      expect(out.kind).toBe('minted');
    }
    const full = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body(),
    });
    expect(full.statusCode).toBe(409);
    expect(z(full.json())['error']).toMatchObject({ code: 'key_limit_reached' });

    const first = (await service.list(WS))[0]?.id ?? '';
    const revoke = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys/${first}/revoke`,
      headers: AUTH,
    });
    expect(revoke.statusCode).toBe(200);
    expect(z(revoke.json())['revoked_at']).toBe('2026-12-08T01:00:00.000Z');
    const again = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys`,
      headers: AUTH,
      payload: body(),
    });
    expect(again.statusCode).toBe(201);
  });

  it("REQ-423: revoking another workspace's key or an unknown id is a 404", async () => {
    const { app, service } = setup();
    const out = await service.mint(WS, {
      label: 'x',
      routes: [ROUTE],
      rpm_limit: 1,
      monthly_budget_micros: 0n,
    });
    const id = out.kind === 'minted' ? out.view.id : '';
    for (const url of [
      `/admin/workspaces/ws_other/gateway-keys/${id}/revoke`,
      `/admin/workspaces/${WS}/gateway-keys/ext_00000000-0000-4000-8000-999999999999/revoke`,
    ]) {
      const res = await app.inject({ method: 'POST', url, headers: AUTH });
      expect(res.statusCode).toBe(404);
    }
    const bad = await app.inject({
      method: 'POST',
      url: `/admin/workspaces/${WS}/gateway-keys/key-1/revoke`,
      headers: AUTH,
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('external keys at the gateway (REQ-423)', () => {
  const KEY = `prism_${'a'.repeat(43)}`;
  const external: VirtualKey = {
    id: 'ext_1',
    workspaceId: WS,
    enabled: true,
    allowedModels: [ROUTE],
    rpmLimit: 10,
    monthlyBudgetMicros: 1_000_000n,
    policy: EXTERNAL_KEY_POLICY,
  };
  const request: ChatRequest = {
    apiKey: KEY,
    model: ROUTE,
    messages: [{ content: 'hello' }],
    maxTokens: 10,
    body: { messages: [{ role: 'user', content: 'hello' }] },
    deadlineMs: undefined,
    idempotencyKey: undefined,
    traceId: undefined,
    otelTraceId: undefined,
  };

  function gateway(externalKeys: boolean) {
    const log = memoryLog();
    const resolved: string[] = [];
    const service = createGatewayService(
      { attemptTimeoutMs: 1_000, minAttemptMs: 100, defaultMaxTokens: 64, holdGraceMs: 1_000 },
      {
        keys: fakeKeys({ [KEY]: external }),
        externalKeys,
        connections: {
          resolve: (ws, alias) => {
            resolved.push(`${ws}:${alias}`);
            return Promise.resolve({
              target: {
                provider: 'conn',
                model: 'chat',
                price: { inputPerMillion: 1n, outputPerMillion: 1n },
              },
              dataControls: { region: null, zeroRetention: false, dataCollection: null },
              structuredOutput: false,
              call: () => Promise.resolve(ok()),
            });
          },
        },
        meter: fakeMeter(),
        upstream: scriptedUpstream([]),
        requests: log,
        log: { warn: () => undefined, info: () => undefined },
        newId: () => 'req-1',
        now: () => 0,
      },
    );
    return { service, log, resolved };
  }

  it('REQ-423: with the flag off an external key is an unknown key', async () => {
    const { service, resolved } = gateway(false);
    const reply = await service.chat(request);
    expect(reply.status).toBe(401);
    expect(resolved).toEqual([]);
  });

  it("REQ-423: with the flag on it is metered and logged under its workspace's connection", async () => {
    const { service, log, resolved } = gateway(true);
    const reply = await service.chat(request);
    expect(reply.status).toBe(200);
    expect(resolved).toEqual([`${WS}:${ROUTE}`]);
    expect(log.rows[0]).toMatchObject({ keyId: 'ext_1', workspaceId: WS, status: 200 });
  });

  it('REQ-423: a route outside the key is refused', async () => {
    const { service } = gateway(true);
    const reply = await service.chat({ ...request, model: 'other/chat' });
    expect(reply.status).toBe(403);
  });
});

function z(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error('not an object');
  return Object.fromEntries(Object.entries(value));
}
