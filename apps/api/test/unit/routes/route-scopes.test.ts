import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  API_KEY_SCOPES,
  ErrorBody,
  FLAG_REGISTRY,
  flagOn,
  FlagsResponse,
  SimulationEvent,
} from '@relay/contract';
import { createLocalSecretCipher } from '@relay/clients';
import { createDb, createPool } from '@relay/db';
import { createMockEmbedder, loadCatalog, loadCatalogs } from '@relay/engine';
import { buildApi, type ApiDeps, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { catalogFilesFor } from '../../../src/lib/catalog-files.js';
import { templateStoreOf } from '../../../src/lib/template-store.js';
import {
  createGatewayAdmin,
  type GatewayAdmin,
} from '../../../src/adapters/gateway-admin-client.js';
import type { ProviderConnectionAudit } from '../../../src/lib/provider-connection-audit.js';
import {
  MULTI_MODE_ROUTE_PERMISSIONS,
  NO_KEY,
  permissionFor,
  ROUTE_PERMISSIONS,
  ROUTE_SCOPES,
  scopeFor,
} from '../../../src/routes/route-scopes.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { wireApi } from '../../../src/wiring.js';
import { byokServiceFor } from '../../../src/byok-provider.js';

const packFile: unknown = JSON.parse(
  readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);
const catalog = loadCatalog(packFile);

const captureStubs = () => ({
  getCapture: vi.fn(),
  setCapture: vi.fn(),
  removeCapture: vi.fn(),
  getContent: vi.fn(),
  route: vi.fn<GatewayAdmin['route']>(),
  mintRunKey: vi.fn<GatewayAdmin['mintRunKey']>(),
  gatewayKey: vi.fn<GatewayAdmin['gatewayKey']>(),
});

const ENV = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@127.0.0.1:1/relay',
  RELAY_DEMO_TOKEN: 't'.repeat(43),
};

/** The real wiring and buildApi over a pool that never connects, and the platform routes it adds. */
async function platformRoutesFor(
  env: Record<string, string>,
  auth: Pick<ApiDeps, 'sessions' | 'access' | 'apiKeys'> = {},
  gateway?: GatewayAdmin,
  connectionAudit?: ProviderConnectionAudit,
): Promise<{
  routes: string[];
  inject: RelayFastify['inject'];
  close: () => Promise<void>;
}> {
  const config = loadApiConfig({ ...ENV, ...env });
  const pool = createPool(
    {
      connectionString: ENV.DATABASE_URL,
      max: 1,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 1_000,
      idleInTransactionTimeoutMs: 1_000,
    },
    { onIdleClientError: () => undefined },
  );
  const extension = loadCatalogs(packFile, {
    extension: flagOn(config.flags, 'RELAY_EXT_CATALOG'),
  }).extension;
  const deps = wireApi({
    db: createDb(pool),
    catalog,
    extension,
    stepCeiling: config.stepCeiling,
    logger: pino({ level: 'silent' }),
    state: { draining: false },
    compile: () => Promise.reject(new Error('unused')),
    embedder: createMockEmbedder(),
    // The pool never connects, so skip the startup read of the stored session limits.
    validateSessionPolicy: () => Promise.resolve(),
    // The real file: production derives the builder catalog from it (REQ-311).
    catalogFiles: catalogFilesFor(packFile, extension !== null),
    flags: { profile: config.profile, flags: [...config.flags] },
    ...(connectionAudit === undefined ? {} : { providerConnectionAudit: connectionAudit }),
    ...(config.secrets === null
      ? {}
      : { secretCipher: createLocalSecretCipher(config.secrets.current, config.secrets.previous) }),
    ...(config.aiGateway === null
      ? {}
      : { aiGateway: gateway ?? createGatewayAdmin(config.aiGateway) }),
    ...(config.slack === null ? {} : { slack: config.slack }),
    ...(config.billing === null ? {} : { billing: config.billing }),
    ...(config.emailApprovals === null ? {} : { emailApprovals: config.emailApprovals }),
    ...(config.teams === null
      ? {}
      : {
          teams: {
            appId: config.teams.appId,
            tenantId: config.teams.tenantId,
            publicUrl: config.teams.publicUrl,
          },
        }),
    ...(flagOn(config.flags, 'RELAY_TEMPLATES') ? { templates: templateStoreOf([]) } : {}),
    ...(config.byok === null
      ? {}
      : { byok: byokServiceFor(config.byok, { pack: catalog, extension }) }),
  });
  const seen: string[] = [];
  // A hook in the platform group, ahead of the real routes, records each route as it is added.
  const app = buildApi(config, {
    ...deps,
    ...auth,
    platformRoutes: [
      (platform) => {
        platform.addHook('onRoute', (r) => {
          for (const m of [r.method].flat()) if (m !== 'HEAD') seen.push(`${m} ${r.url}`);
        });
      },
      ...deps.platformRoutes,
    ],
  });
  await app.ready();
  return {
    routes: [...new Set(seen)].sort(),
    inject: app.inject.bind(app),
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

describe('route scopes', () => {
  it('REQ-333: the sandbox route stops at the configured worker step ceiling', async () => {
    const api = await platformRoutesFor({ ENGINE_MAX_STEPS_CEILING: '51' });
    try {
      const response = await api.inject({
        method: 'POST',
        url: '/sandbox/simulate',
        headers: { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` },
        payload: {
          definition: {
            id: 'wf_ceiling',
            name: 'Ceiling',
            trigger: { type: 'manual' },
            entry: 'n0',
            limits: { max_steps: 60, timeout_seconds: 60, max_ai_tokens: 0 },
            nodes: Array.from({ length: 60 }, (_, i) => ({
              id: `n${String(i)}`,
              type: 'notify',
              params: { channel: 'chat', to: '#test', message: 'test' },
              next: i === 59 ? null : `n${String(i + 1)}`,
            })),
          },
        },
      });
      expect(response.statusCode).toBe(200);
      const events = response.body
        .trimEnd()
        .split('\n')
        .map((line) => SimulationEvent.parse(JSON.parse(line)));
      expect(events.at(-1)).toMatchObject({
        type: 'end',
        status: 'failed',
        node_id: 'n51',
        steps_executed: 51,
        error: { code: 'max_steps_exceeded' },
      });
    } finally {
      await api.close();
    }
  });

  it('REQ-443: production Features returns the registry and resolved API flags to a viewer', async () => {
    const api = await platformRoutesFor(
      { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_API_KEYS: 'false' },
      {
        sessions: {
          find: () => Promise.resolve({ sessionId: 'ses_1', userId: 'usr_1' }),
          touch: () => undefined,
        },
        access: {
          workspaceId: 'ws_default',
          accessOf: () => Promise.resolve({ role: 'viewer', grants: new Map(), caps: new Map() }),
          workflowOf: () => Promise.resolve(null),
        },
      },
    );
    try {
      const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}` };
      const boot = await api.inject({ method: 'GET', url: '/ops/flags', headers });
      expect(boot.statusCode).toBe(200);
      const flags = FlagsResponse.parse(boot.json());
      const features = await api.inject({ method: 'GET', url: '/admin/features', headers });
      expect(features.statusCode).toBe(200);
      // Features lists the flags without /ops/flags's step ceiling (REQ-373).
      expect(features.json()).toEqual({
        profile: flags.profile,
        flags: flags.flags,
        registry: FLAG_REGISTRY.map(({ name, description, graded, defaults }) => ({
          name,
          description,
          graded,
          default: defaults.production,
        })),
      });
      expect(flags.flags.find(({ name }) => name === 'RELAY_API_KEYS')).toMatchObject({
        value: false,
        source: 'env',
      });
      expect(flags.flags.some(({ name }) => name === 'RELAY_SSRF_GUARD')).toBe(false);
    } finally {
      await api.close();
    }
  });

  it('REQ-443: Features is absent in graded and refuses unauthenticated and bearer requests in production', async () => {
    const graded = await platformRoutesFor({});
    const key = mintApiKey('test').key;
    const prod = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RELAY_RATE_LIMITS: 'false',
      },
      {
        apiKeys: {
          env: 'test',
          servedWorkspaceId: 'ws_default',
          find: () =>
            Promise.resolve({
              id: 'key_1',
              workspaceId: 'ws_default',
              scopes: [...API_KEY_SCOPES],
            }),
          touch: () => undefined,
        },
      },
    );
    try {
      const request = { method: 'GET', url: '/admin/features' } as const;
      const demo = { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` };
      expect(graded.routes).not.toContain('GET /admin/features');
      expect((await graded.inject({ ...request, headers: demo })).statusCode).toBe(404);
      expect((await prod.inject(request)).statusCode).toBe(401);
      expect((await prod.inject({ ...request, headers: demo })).statusCode).toBe(403);
      expect(
        (await prod.inject({ ...request, headers: { authorization: `Bearer ${key}` } })).statusCode,
      ).toBe(403);
    } finally {
      await Promise.all([graded.close(), prod.close()]);
    }
  });

  it('REQ-430, REQ-446: graded keeps the v1 route surface and the demo token cannot manage production settings', async () => {
    const graded = await platformRoutesFor({});
    const prod = await platformRoutesFor({
      RELAY_PROFILE: 'production',
      RELAY_DEMO_TOKEN_DISABLED: 'false',
    });
    try {
      expect(graded.routes.filter((route) => route.includes('/settings/'))).toEqual([]);
      const res = await prod.inject({
        method: 'PUT',
        url: '/settings/runtime/api_key',
        headers: { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` },
        payload: { version: 0, value: 10 },
      });
      expect(res.statusCode).toBe(403);
    } finally {
      await Promise.all([graded.close(), prod.close()]);
    }
  });

  it('REQ-435: the graded API omits members and production accepts only session credentials', async () => {
    const graded = await platformRoutesFor({});
    const production = await platformRoutesFor({
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_DEMO_TOKEN_DISABLED: 'false',
    });
    const authorization = `Bearer ${ENV.RELAY_DEMO_TOKEN}`;
    const token = `rly_inv_${'A'.repeat(43)}`;
    try {
      for (const [api, expected] of [
        [graded, 404],
        [production, 403],
      ] as const) {
        expect(
          (await api.inject({ url: '/workspace/members', headers: { authorization } })).statusCode,
        ).toBe(expected);
        expect(
          (
            await api.inject({
              method: 'POST',
              url: '/workspace/invites/accept',
              headers: { authorization, 'x-relay-csrf': '1' },
              payload: { token },
            })
          ).statusCode,
        ).toBe(expected);
      }
      const unsigned = await production.inject({
        method: 'POST',
        url: '/workspace/invites/accept',
        headers: { 'x-relay-csrf': '1' },
        payload: { token },
      });
      expect(unsigned.statusCode).toBe(401);
      expect(unsigned.headers['cache-control']).toContain('no-store');
      expect(
        (
          await production.inject({
            method: 'POST',
            url: '/workspace/invites/accept',
            headers: { 'x-relay-csrf': '1' },
            payload: { token, role: 'owner' },
          })
        ).statusCode,
      ).toBe(400);
    } finally {
      await Promise.all([graded.close(), production.close()]);
    }
  });

  it('REQ-431: setup is absent under graded and production defaults', async () => {
    const graded = await platformRoutesFor({});
    const production = await platformRoutesFor({ RELAY_PROFILE: 'production' });
    const enabled = await platformRoutesFor({
      RELAY_PROFILE: 'production',
      RELAY_SETUP_WIZARD: 'true',
      RELAY_DEMO_TOKEN_DISABLED: 'false',
    });
    try {
      for (const api of [graded, production]) {
        expect(api.routes).not.toContain('GET /workspace/setup');
        expect(api.routes).not.toContain('PUT /workspace/setup');
      }
      expect(enabled.routes).toContain('GET /workspace/setup');
      expect(enabled.routes).toContain('PUT /workspace/setup');
      const headers = { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` };
      const flags = await graded.inject({ url: '/ops/flags', headers });
      expect(
        FlagsResponse.parse(flags.json()).flags.some(({ name }) => name === 'RELAY_SETUP_WIZARD'),
      ).toBe(false);
      expect((await enabled.inject({ url: '/workspace/setup', headers })).statusCode).toBe(403);
      expect(() => loadApiConfig({ ...ENV, RELAY_SETUP_WIZARD: 'true' })).toThrow(
        /RELAY_SETUP_WIZARD/,
      );
    } finally {
      await Promise.all([graded.close(), production.close(), enabled.close()]);
    }
  });

  it('REQ-212, REQ-213: the permission table lists exactly the platform routes the production api registers', async () => {
    // Every v2 flag that adds routes is on, so the table must cover them all.
    const api = await platformRoutesFor({
      RELAY_PROFILE: 'production',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 1).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_CONNECTIONS: 'true',
      RELAY_FAILURE_ROUTING: 'true',
      RELAY_RECOVERY: 'true',
      RELAY_SETUP_WIZARD: 'true',
      RELAY_STEP_COMMENTS: 'true',
      RELAY_WORKSPACE_PROJECTS: 'true',
      RELAY_BUILDER_PRESENCE: 'true',
      RELAY_INTAKE_HOLD: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_APPROVAL_POLICIES: 'true',
      RELAY_OPENAPI_IMPORT: 'true',
      RELAY_COST_LEDGER: 'true',
      RELAY_AI_BUDGETS: 'true',
      RELAY_EVAL_SUITES: 'true',
      RELAY_SPEND_ANOMALIES: 'true',
      RELAY_AI_INSIGHTS: 'true',
      RELAY_KNOWLEDGE_BASE: 'true',
      RELAY_GATEWAY_KEYS: 'true',
      RELAY_RETRY_POLICIES: 'true',
      RELAY_PROMPT_REGISTRY: 'true',
      RELAY_APPROVAL_RECEIPTS: 'true',
      RELAY_GIT_WORKFLOWS: 'true',
      RELAY_SECRET_BINDINGS: 'true',
      RELAY_PROMOTIONS: 'true',
      RELAY_AI_DRIFT: 'true',
      RELAY_SAMPLE_CAPTURE: 'true',
      RELAY_DRAFT_REVIEW: 'true',
      RELAY_CONCURRENCY_KEYS: 'true',
      RELAY_TEMPLATES: 'true',
      RELAY_SANDBOX_LIVE_AI: 'true',
      RELAY_EXAMPLES: 'true',
      RELAY_WORKSPACE_TEMPLATES: 'true',
      RELAY_BYOK: 'true',
      RELAY_BYOK_GATEWAY_URL: 'http://127.0.0.1:9/v1',
      RELAY_BYOK_GATEWAY_KEY: 'b'.repeat(32),
      RELAY_BYOK_MODELS: 'openai/gpt-4o-mini',
      AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
      AI_GATEWAY_ADMIN_TOKEN: 'x'.repeat(32),
      RELAY_EXT_CATALOG: 'true',
      RELAY_SLACK_APPROVALS: 'true',
      RELAY_SLACK_SIGNING_SECRET: 's'.repeat(32),
      RELAY_EMAIL_APPROVALS: 'true',
      RELAY_APPROVAL_LINK_SECRET: 'l'.repeat(32),
      RELAY_TEAMS_APPROVALS: 'true',
      RELAY_TEAMS_APP_ID: '11111111-2222-4333-8444-555555555555',
      RELAY_TEAMS_APP_PASSWORD: 'p'.repeat(32),
      RELAY_TEAMS_TENANT_ID: '66666666-7777-4888-8999-000000000000',
      RELAY_PUBLIC_URL: 'https://relay.example.com',
      RELAY_BILLING: 'true',
      STRIPE_WEBHOOK_SECRET: 'w'.repeat(32),
      STRIPE_SECRET_KEY: 'k'.repeat(32),
      STRIPE_TEAM_PRICE_ID: 'price_team1',
    });
    await api.close();
    expect(api.routes).toEqual(Object.keys(ROUTE_PERMISSIONS).sort());
    expect(Object.keys(ROUTE_SCOPES).sort()).toEqual(Object.keys(ROUTE_PERMISSIONS).sort());
  });

  it('REQ-781: a multi-mode api adds exactly the multi-mode routes, each needing an admin and no key; single mode adds none', async () => {
    const multiEnv = {
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_DEMO_TOKEN: '',
      RELAY_DEMO_TOKEN_DISABLED: 'true',
      RELAY_LOCAL_LOGIN: 'true',
    };
    const single = await platformRoutesFor({
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
    });
    await single.close();
    setTenancyMode('multi');
    try {
      const multi = await platformRoutesFor(multiEnv);
      await multi.close();
      const added = multi.routes.filter((r) => !single.routes.includes(r));
      expect(added).toEqual(Object.keys(MULTI_MODE_ROUTE_PERMISSIONS).sort());
    } finally {
      setTenancyMode('single');
    }
    for (const route of Object.keys(MULTI_MODE_ROUTE_PERMISSIONS)) {
      expect(single.routes).not.toContain(route);
      expect(Object.keys(ROUTE_PERMISSIONS)).not.toContain(route);
      const [method, url] = route.split(' ');
      expect(permissionFor(method ?? '', url)).toEqual({
        action: 'members:manage',
        target: 'workspace',
      });
      expect(scopeFor(method ?? '', url)).toBe(NO_KEY);
    }
  });

  it('REQ-411: production proxies registration from a workspace admin and hides the routes when disabled', async () => {
    const env = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
      AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
    };
    const workspaceId = 'ws_provider_test';
    const auth = {
      sessions: {
        find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
        touch: () => undefined,
      },
      access: {
        workspaceId,
        accessOf: () =>
          Promise.resolve({ role: 'admin' as const, grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    };
    const fields = {
      provider: 'provider',
      baseUrl: 'https://models.example.com/v1',
      models: ['chat'],
    };
    const key = randomUUID();
    const summary = {
      ...fields,
      id: randomUUID(),
      enabled: false,
      keyLastFour: key.slice(-4),
      keyFingerprint: 'a'.repeat(64),
    };
    const connection = vi
      .fn<GatewayAdmin['connection']>()
      .mockResolvedValue({ kind: 'ok', body: summary });
    const gateway: GatewayAdmin = { connection, listRequests: vi.fn(), ...captureStubs() };
    // The pool never connects, so the audit row (REQ-424) is a stand-in here.
    const audit = {
      record: vi.fn<ProviderConnectionAudit['record']>().mockResolvedValue(true),
      outcomeUnknown: vi.fn<ProviderConnectionAudit['outcomeUnknown']>(),
    };
    const disabled = await platformRoutesFor(env, auth, gateway, audit);
    const enabled = await platformRoutesFor(
      { ...env, RELAY_PROVIDER_CONNECTIONS: 'true' },
      auth,
      gateway,
      audit,
    );
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const request = {
      method: 'POST' as const,
      url: '/ai/connections',
      headers,
      payload: { ...fields, apiKey: key },
    };
    try {
      expect((await disabled.inject(request)).statusCode).toBe(404);
      expect((await enabled.inject({ ...request, headers: {} })).statusCode).toBe(401);
      const invalid = await enabled.inject({
        ...request,
        payload: { ...request.payload, baseUrl: 'not a URL' },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.body).not.toContain(key);
      expect(connection).not.toHaveBeenCalled();
      const result = await enabled.inject(request);
      expect(result.statusCode).toBe(200);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.json()).toEqual(summary);
      expect(result.body).not.toContain(key);
      expect(connection).toHaveBeenCalledWith(workspaceId, {
        operation: 'register',
        input: request.payload,
      });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ actorType: 'user' }), {
        operation: 'register',
        connection: summary,
      });
      connection.mockResolvedValueOnce({ kind: 'ok', body: { ...summary, apiKey: key } });
      const unsafe = await enabled.inject(request);
      expect(unsafe.statusCode).toBe(500);
      expect(unsafe.body).not.toContain(key);
    } finally {
      await Promise.all([enabled.close(), disabled.close()]);
    }
  });

  it('REQ-411: synchronously sends sanitized registration errors for oversized and unsupported bodies', async () => {
    const connection = vi.fn<GatewayAdmin['connection']>();
    const api = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://localhost:9',
        AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
      },
      {
        sessions: {
          find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
          touch: () => undefined,
        },
        access: {
          workspaceId: 'ws_default',
          accessOf: () => Promise.resolve({ role: 'admin', grants: new Map(), caps: new Map() }),
          workflowOf: () => Promise.resolve(null),
        },
      },
      { connection, listRequests: vi.fn(), ...captureStubs() },
    );
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const key = randomUUID();
    const send = (type: string, payload: string) =>
      api.inject({
        method: 'POST',
        url: '/ai/connections',
        headers: { ...headers, 'content-type': type },
        payload,
      });
    try {
      const oversized = await send(
        'application/json',
        JSON.stringify({ apiKey: key.repeat(1_000) }),
      );
      expect(oversized.statusCode).toBe(413);
      expect(oversized.body).not.toContain(key);
      const unsupported = await send('application/octet-stream', key);
      expect(unsupported.statusCode).toBe(400);
      expect(unsupported.body).not.toContain(key);
      expect(connection).not.toHaveBeenCalled();
    } finally {
      await api.close();
    }
  });

  it('REQ-411: forwards the session workspace for request searches and rejects caller-supplied scope', async () => {
    const workspaceId = 'ws_provider_viewer';
    const listRequests = vi
      .fn<GatewayAdmin['listRequests']>()
      .mockResolvedValue({ kind: 'ok', body: { requests: [], next_cursor: null } });
    const api = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://localhost:9',
        AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
      },
      {
        sessions: {
          find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
          touch: () => undefined,
        },
        access: {
          workspaceId,
          accessOf: () => Promise.resolve({ role: 'viewer', grants: new Map(), caps: new Map() }),
          workflowOf: () => Promise.resolve(null),
        },
      },
      { connection: vi.fn(), listRequests, ...captureStubs() },
    );
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}` };
    try {
      expect(
        (await api.inject({ url: '/ai/requests?workspace_id=ws_other', headers })).statusCode,
      ).toBe(400);
      expect(listRequests).not.toHaveBeenCalled();
      expect((await api.inject({ url: '/ai/requests?limit=1', headers })).statusCode).toBe(200);
      expect(listRequests).toHaveBeenCalledWith({ workspace_id: workspaceId, limit: '1' });
    } finally {
      await api.close();
    }
  });

  it('REQ-412: key routes need an admin session, use its workspace, and never echo a key', async () => {
    const workspaceId = 'ws_provider_keys';
    const connectionId = randomUUID();
    const list = { connectionId, keys: [] };
    const connection = vi
      .fn<GatewayAdmin['connection']>()
      .mockResolvedValue({ kind: 'ok', body: list });
    const api = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
        AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
      },
      {
        sessions: {
          find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
          touch: () => undefined,
        },
        access: {
          workspaceId,
          accessOf: () =>
            Promise.resolve({ role: 'admin' as const, grants: new Map(), caps: new Map() }),
          workflowOf: () => Promise.resolve(null),
        },
      },
      { connection, listRequests: vi.fn(), ...captureStubs() },
    );
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const url = `/ai/connections/${connectionId}/keys`;
    const apiKey = `sk-${randomUUID()}`;
    try {
      expect((await api.inject({ url })).statusCode).toBe(401);
      const listed = await api.inject({ url, headers });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.headers['cache-control']).toBe('no-store');
      expect(connection).toHaveBeenLastCalledWith(workspaceId, {
        operation: 'keys',
        id: connectionId,
      });
      const bad = await api.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'content-type': 'application/json' },
        payload: `{"apiKey":"${apiKey}"`,
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.body).not.toContain(apiKey);
      // The pool never connects, so the audit row can't be written: a 500, not a success.
      const unaudited = await api.inject({ method: 'POST', url, headers, payload: { apiKey } });
      expect(connection).toHaveBeenLastCalledWith(workspaceId, {
        operation: 'rotate',
        id: connectionId,
        input: { apiKey },
      });
      expect(unaudited.statusCode).toBe(500);
      expect(unaudited.body).not.toContain(apiKey);
      expect(
        (await api.inject({ method: 'POST', url: `${url}/not-a-uuid/revoke`, headers })).statusCode,
      ).toBe(400);
    } finally {
      await api.close();
    }
  });

  it("REQ-414: a connection's model catalog needs an admin session, uses its workspace, and passes only a valid list", async () => {
    const workspaceId = 'ws_model_catalog';
    const connectionId = randomUUID();
    const catalog = {
      connectionId,
      models: [
        {
          model: 'vendor/chat',
          structuredOutput: true,
          contextTokens: 128_000,
          inputPerMillion: 100,
          outputPerMillion: 200,
        },
      ],
    };
    const connection = vi
      .fn<GatewayAdmin['connection']>()
      .mockResolvedValueOnce({ kind: 'ok', body: catalog })
      .mockResolvedValueOnce({ kind: 'not_found' })
      .mockResolvedValueOnce({ kind: 'ok', body: { ...catalog, models: [{ model: 'x' }] } });
    const api = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
        AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
      },
      {
        sessions: {
          find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
          touch: () => undefined,
        },
        access: {
          workspaceId,
          accessOf: () =>
            Promise.resolve({ role: 'admin' as const, grants: new Map(), caps: new Map() }),
          workflowOf: () => Promise.resolve(null),
        },
      },
      { connection, listRequests: vi.fn(), ...captureStubs() },
    );
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const url = `/ai/connections/${connectionId}/models`;
    try {
      expect((await api.inject({ url })).statusCode).toBe(401);
      const listed = await api.inject({ url, headers });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json()).toEqual(catalog);
      expect(listed.headers['cache-control']).toBe('no-store');
      expect(connection).toHaveBeenLastCalledWith(workspaceId, {
        operation: 'models',
        id: connectionId,
      });
      expect((await api.inject({ url, headers })).statusCode).toBe(404);
      expect((await api.inject({ url, headers })).statusCode).toBe(500);
      expect((await api.inject({ url: '/ai/connections/nope/models', headers })).statusCode).toBe(
        400,
      );
    } finally {
      await api.close();
    }
  });

  it('REQ-415: any member reads routes, only an admin saves or retires one, and both use the session workspace', async () => {
    const workspaceId = 'ws_routes';
    const connectionId = randomUUID();
    const version = {
      alias: 'smart',
      version: 2,
      steps: [{ connectionId, model: 'vendor/chat', timeoutMs: 20_000, fallback: true }],
      retired: false,
      createdAt: '2026-12-07T23:00:00.000000Z',
    };
    const change = { route: version, previousVersion: 1, changes: [] };
    let role: 'viewer' | 'admin' = 'viewer';
    const route = vi.fn<GatewayAdmin['route']>((_ws, request) =>
      Promise.resolve(
        request.operation === 'list'
          ? { kind: 'ok', body: [version] }
          : request.operation === 'history'
            ? { kind: 'ok', body: { alias: 'smart', versions: [version] } }
            : { kind: 'ok', body: change },
      ),
    );
    const api = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
        AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
      },
      {
        sessions: {
          find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
          touch: () => undefined,
        },
        access: {
          workspaceId,
          accessOf: () => Promise.resolve({ role, grants: new Map(), caps: new Map() }),
          workflowOf: () => Promise.resolve(null),
        },
      },
      { connection: vi.fn(), listRequests: vi.fn(), ...captureStubs(), route },
    );
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const payload = { steps: version.steps, expectedVersion: 1 };
    try {
      expect((await api.inject({ url: '/ai/routes' })).statusCode).toBe(401);
      const listed = await api.inject({ url: '/ai/routes', headers });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json()).toEqual([version]);
      expect(listed.headers['cache-control']).toBe('no-store');
      expect((await api.inject({ url: '/ai/routes/smart', headers })).statusCode).toBe(200);
      expect(route).toHaveBeenLastCalledWith(workspaceId, { operation: 'history', alias: 'smart' });
      const viewerSave = await api.inject({
        method: 'POST',
        url: '/ai/routes/smart',
        headers,
        payload,
      });
      expect(viewerSave.statusCode).toBe(403);
      const calls = route.mock.calls.length;
      role = 'admin';
      const saved = await api.inject({ method: 'POST', url: '/ai/routes/smart', headers, payload });
      expect(route.mock.calls.length).toBe(calls + 1);
      expect(route).toHaveBeenLastCalledWith(workspaceId, {
        operation: 'save',
        alias: 'smart',
        input: payload,
      });
      // The pool never connects, so the audit row can't be written: a 500, never a silent success.
      expect(saved.statusCode).toBe(500);
      for (const url of ['/ai/routes/Bad', '/ai/routes/has%2Fslash']) {
        expect((await api.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(400);
      }
      expect(
        (
          await api.inject({
            method: 'POST',
            url: '/ai/routes/smart',
            headers,
            payload: { steps: [{ ...version.steps[0], connectionId: connectionId.toUpperCase() }] },
          })
        ).statusCode,
      ).toBe(400);
      expect(route.mock.calls.length).toBe(calls + 1);
    } finally {
      await api.close();
    }
  });

  it('REQ-415: the route endpoints are absent with either flag off and refuse an API key', async () => {
    const base = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
      AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
    };
    const session = {
      sessions: {
        find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
        touch: () => undefined,
      },
      access: {
        workspaceId: 'ws_default',
        accessOf: () =>
          Promise.resolve({ role: 'owner' as const, grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    };
    const route = vi.fn<GatewayAdmin['route']>();
    const gateway = { connection: vi.fn(), listRequests: vi.fn(), ...captureStubs(), route };
    const key = mintApiKey('test').key;
    const noConnections = await platformRoutesFor(
      { ...base, RELAY_PROVIDER_CONNECTIONS: 'false' },
      session,
      gateway,
    );
    const noGateway = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        // Connections need the gateway flag (config refuses the pair), so gateway off means both off.
        RELAY_AI_GATEWAY: 'false',
        RELAY_PROVIDER_CONNECTIONS: 'false',
      },
      session,
      gateway,
    );
    const withKey = await platformRoutesFor(
      { ...base, RELAY_DEMO_TOKEN_DISABLED: 'false', RELAY_RATE_LIMITS: 'false' },
      {
        apiKeys: {
          env: 'test',
          servedWorkspaceId: 'ws_default',
          find: () =>
            Promise.resolve({
              id: 'key_1',
              workspaceId: 'ws_default',
              scopes: [...API_KEY_SCOPES],
            }),
          touch: () => undefined,
        },
      },
      gateway,
    );
    const cookie = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const bearer = { authorization: `Bearer ${key}` };
    const payload = {
      steps: [{ connectionId: randomUUID(), model: 'm', timeoutMs: 5_000, fallback: true }],
    };
    const requests = [
      { method: 'GET', url: '/ai/routes' },
      { method: 'GET', url: '/ai/routes/smart' },
      { method: 'POST', url: '/ai/routes/smart', payload },
      { method: 'POST', url: '/ai/routes/smart/retire', payload: {} },
    ] as const;
    try {
      for (const api of [noConnections, noGateway]) {
        expect(api.routes.filter((r) => r.includes('/ai/routes'))).toEqual([]);
        for (const req of requests) {
          const res = await api.inject({ ...req, headers: cookie });
          expect(res.statusCode, `${req.method} ${req.url}`).toBe(404);
        }
      }
      for (const req of requests) {
        const res = await withKey.inject({ ...req, headers: bearer });
        expect(res.statusCode, `${req.method} ${req.url}`).toBe(403);
      }
      expect(route).not.toHaveBeenCalled();
    } finally {
      await Promise.all([noConnections.close(), noGateway.close(), withKey.close()]);
    }
  });

  it('REQ-416: any member reads the run key, only an admin mints one, never an API key, and only with secrets on', async () => {
    const base = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
      AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
    };
    const secrets = {
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 1).toString('base64'),
    };
    let role: 'viewer' | 'admin' = 'viewer';
    const session = {
      sessions: {
        find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
        touch: () => undefined,
      },
      access: {
        workspaceId: 'ws_run_key',
        accessOf: () => Promise.resolve({ role, grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    };
    const mintRunKey = vi.fn<GatewayAdmin['mintRunKey']>();
    const gateway = { connection: vi.fn(), listRequests: vi.fn(), ...captureStubs(), mintRunKey };
    const on = await platformRoutesFor({ ...base, ...secrets }, session, gateway);
    const noSecrets = await platformRoutesFor(base, session, gateway);
    const noConnections = await platformRoutesFor(
      { ...base, ...secrets, RELAY_PROVIDER_CONNECTIONS: 'false' },
      session,
      gateway,
    );
    // Connections need the gateway flag, so gateway off means both off.
    const noGateway = await platformRoutesFor(
      {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        ...secrets,
        RELAY_AI_GATEWAY: 'false',
        RELAY_PROVIDER_CONNECTIONS: 'false',
      },
      session,
      gateway,
    );
    const withKey = await platformRoutesFor(
      { ...base, ...secrets, RELAY_DEMO_TOKEN_DISABLED: 'false', RELAY_RATE_LIMITS: 'false' },
      {
        apiKeys: {
          env: 'test',
          servedWorkspaceId: 'ws_default',
          find: () =>
            Promise.resolve({
              id: 'key_1',
              workspaceId: 'ws_default',
              scopes: [...API_KEY_SCOPES],
            }),
          touch: () => undefined,
        },
      },
      gateway,
    );
    const cookie = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const bearer = { authorization: `Bearer ${mintApiKey('test').key}` };
    try {
      expect(on.routes).toEqual(expect.arrayContaining(['GET /ai/run-key', 'POST /ai/run-key']));
      expect((await on.inject({ url: '/ai/run-key' })).statusCode).toBe(401);
      // The pool never connects: a read gets as far as the database.
      const read = await on.inject({ url: '/ai/run-key', headers: cookie });
      expect([500, 503]).toContain(read.statusCode);
      expect(read.headers['cache-control']).toBe('no-store');
      const viewerMint = await on.inject({ method: 'POST', url: '/ai/run-key', headers: cookie });
      expect(viewerMint.statusCode).toBe(403);
      role = 'admin';
      const adminMint = await on.inject({ method: 'POST', url: '/ai/run-key', headers: cookie });
      expect([500, 503]).toContain(adminMint.statusCode);
      for (const method of ['GET', 'POST'] as const) {
        expect(
          (await withKey.inject({ method, url: '/ai/run-key', headers: bearer })).statusCode,
        ).toBe(403);
        expect(
          (await noSecrets.inject({ method, url: '/ai/run-key', headers: cookie })).statusCode,
        ).toBe(404);
      }
      for (const api of [noSecrets, noConnections, noGateway]) {
        expect(api.routes.filter((r) => r.includes('/ai/run-key'))).toEqual([]);
        expect((await api.inject({ url: '/ai/run-key', headers: cookie })).statusCode).toBe(404);
      }
      // Nothing reached the gateway: a mint claims its lease in the database first.
      expect(mintRunKey).not.toHaveBeenCalled();
    } finally {
      await Promise.all([
        on.close(),
        noSecrets.close(),
        noConnections.close(),
        noGateway.close(),
        withKey.close(),
      ]);
    }
  });

  it("REQ-411, REQ-424: a session's capture setting, change and call text are asked for in its own workspace only", async () => {
    const env = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
      AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
    };
    const authFor = (workspaceId: string) => ({
      sessions: {
        find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
        touch: () => undefined,
      },
      access: {
        workspaceId,
        accessOf: () =>
          Promise.resolve({ role: 'owner' as const, grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
    });
    const id = randomUUID();
    const content = {
      request_id: id,
      created_at: '2026-12-05T09:00:00.000001Z',
      messages: [{ role: 'user', content: 'hi' }],
      answer: null,
    };
    const getCapture = vi.fn<GatewayAdmin['getCapture']>().mockResolvedValue({
      kind: 'ok',
      body: { enabled: false, retention_days: 7, updated_at: '2026-12-05T10:00:00.000000Z' },
    });
    const view = { enabled: false, retention_days: 7, updated_at: null };
    const after = { ...view, enabled: true, updated_at: '2026-12-05T10:30:00.000000Z' };
    const setCapture = vi
      .fn<GatewayAdmin['setCapture']>()
      .mockResolvedValue({ kind: 'ok', body: { before: view, after } });
    const removeCapture = vi
      .fn<GatewayAdmin['removeCapture']>()
      .mockResolvedValue({ kind: 'ok', body: { removed: true } });
    const getContent = vi
      .fn<GatewayAdmin['getContent']>()
      .mockResolvedValue({ kind: 'ok', body: content });
    const gateway: GatewayAdmin = {
      connection: vi.fn(),
      listRequests: vi.fn(),
      mintRunKey: vi.fn(),
      getCapture,
      setCapture,
      removeCapture,
      getContent,
      route: vi.fn(),
      gatewayKey: vi.fn(),
    };
    const other = await platformRoutesFor(env, authFor('ws_provider_test'), gateway);
    const headers = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    try {
      expect((await other.inject({ method: 'GET', url: '/ai/capture', headers })).statusCode).toBe(
        200,
      );
      expect(
        (
          await other.inject({
            method: 'PUT',
            url: '/ai/capture',
            headers,
            payload: { enabled: true },
          })
        ).statusCode,
      ).toBe(500);
      expect(
        (await other.inject({ method: 'GET', url: `/ai/requests/${id}/content`, headers }))
          .statusCode,
      ).toBe(500);
      expect(getCapture.mock.calls).toEqual([['ws_provider_test']]);
      expect(setCapture.mock.calls).toEqual([['ws_provider_test', { enabled: true }]]);
      expect(removeCapture.mock.calls).toEqual([['ws_provider_test', after.updated_at]]);
      expect(getContent.mock.calls).toEqual([['ws_provider_test', id]]);
    } finally {
      await other.close();
    }
    const home = await platformRoutesFor(env, authFor('ws_default'), gateway);
    try {
      expect((await home.inject({ url: '/ai/capture', headers })).statusCode).toBe(200);
      expect(getCapture.mock.calls.at(-1)).toEqual(['ws_default']);
    } finally {
      await home.close();
    }
  });

  it('REQ-212, REQ-281, REQ-283, REQ-368, REQ-382, REQ-383, REQ-417, REQ-446, REQ-461, REQ-466, REQ-475: every platform route has its expected key scope', () => {
    expect(ROUTE_SCOPES).toEqual({
      'GET /ops/flags': 'any_key',
      'GET /ops/health': 'settings:manage',
      'POST /ops/client-errors': 'no_key',
      'GET /organization': 'no_key',
      'PATCH /organization': 'no_key',
      'GET /workspace': 'no_key',
      'PATCH /workspace': 'no_key',
      'GET /projects': 'no_key',
      'POST /projects': 'no_key',
      'PATCH /projects/:projectId': 'no_key',
      'DELETE /projects/:projectId': 'no_key',
      'GET /projects/:projectId/grants': 'no_key',
      'PUT /projects/:projectId/grants/:userId': 'no_key',
      'DELETE /projects/:projectId/grants/:userId': 'no_key',
      'PUT /workflows/:workflowId/project': 'no_key',
      'POST /workflows/compile': 'workflows:write',
      'POST /workflows/validate': 'workflows:read',
      'POST /sandbox/simulate': 'workflows:read',
      'POST /sandbox/simulate/live': 'no_key',
      'GET /addons': 'no_key',
      'POST /addons/compile': 'no_key',
      'POST /addons/chat': 'no_key',
      'GET /catalog': 'workflows:read',
      'GET /catalog/workflows': 'workflows:read',
      'GET /catalog/connections': 'workflows:read',
      'PUT /integrations/:name': 'settings:manage',
      'GET /integrations': 'workflows:read',
      'GET /integrations/:name': 'workflows:read',
      'GET /integrations/:name/operations/:operation_id': 'workflows:read',
      'GET /integrations/:name/diff': 'workflows:read',
      'PUT /integrations/:name/mark': 'settings:manage',
      'DELETE /integrations/:name/mark': 'settings:manage',
      'GET /integrations/:name/mark/light.svg': 'workflows:read',
      'GET /integrations/:name/mark/dark.svg': 'workflows:read',
      'GET /workflows': 'workflows:read',
      'GET /workflows/:workflowId': 'workflows:read',
      'GET /workflows/:workflowId/builder': 'workflows:read',
      'POST /workflows': 'workflows:write',
      'PUT /workflows/:workflowId': 'workflows:write',
      'PUT /workflows/:workflowId/builder/ui': 'workflows:write',
      'PUT /workflows/:workflowId/builder/presence': 'workflows:read',
      'DELETE /workflows/:workflowId/builder/presence': 'workflows:read',
      'PUT /workflows/:workflowId/builder/lock': 'workflows:write',
      'GET /workflows/:workflowId/samples': 'workflows:read',
      'POST /workflows/:workflowId/samples': 'workflows:write',
      'GET /workflows/:workflowId/samples/:sampleId': 'runs:read',
      'PUT /workflows/:workflowId/samples/:sampleId': 'workflows:write',
      'DELETE /workflows/:workflowId/samples/:sampleId': 'workflows:write',
      'PUT /workflows/:workflowId/pins/:nodeId': 'workflows:write',
      'DELETE /workflows/:workflowId/pins/:nodeId': 'workflows:write',
      'POST /workflows/:workflowId/sample-captures': 'workflows:write',
      'GET /workflows/:workflowId/sample-captures/:captureId': 'workflows:read',
      'GET /workflows/:workflowId/comments': 'workflows:read',
      'POST /workflows/:workflowId/comments': 'workflows:read',
      'POST /workflows/:workflowId/comments/:threadId/resolve': 'workflows:read',
      'POST /workflows/:workflowId/comments/:threadId/reopen': 'workflows:read',
      'GET /workflows/:workflowId/test-cases': 'workflows:read',
      'PUT /workflows/:workflowId/test-cases/:name': 'workflows:write',
      'DELETE /workflows/:workflowId/test-cases/:name': 'workflows:write',
      'POST /workflows/:workflowId/test-cases/run': 'workflows:read',
      'GET /workflows/:workflowId/builder/draft': 'workflows:read',
      'PUT /workflows/:workflowId/builder/draft': 'workflows:write',
      'POST /workflows/:workflowId/builder/draft/commit': 'workflows:write',
      'POST /workflows/:workflowId/builder/draft/compile': 'workflows:write',
      'DELETE /workflows/:workflowId/builder/draft': 'workflows:write',
      'POST /workflows/:workflowId/publish': 'workflows:write',
      'POST /workflows/:workflowId/schedule/pause': 'workflows:write',
      'POST /workflows/:workflowId/schedule/resume': 'workflows:write',
      'GET /workflows/:workflowId/intake-hold': 'workflows:read',
      'PUT /workflows/:workflowId/intake-hold': 'workflows:write',
      'DELETE /workflows/:workflowId/intake-hold': 'workflows:write',
      'GET /workflows/:workflowId/versions': 'workflows:read',
      'GET /workflows/:workflowId/risk': 'workflows:read',
      'GET /workflows/:workflowId/ai-health': 'workflows:read',
      'GET /workflows/:workflowId/versions/:version': 'workflows:read',
      'GET /workflows/:workflowId/diff': 'workflows:read',
      'GET /workflows/:workflowId/schedule': 'workflows:read',
      'POST /workflows/:workflowId/versions/:version/rollback': 'workflows:write',
      'POST /workflows/:workflowId/versions/:version/export': 'workflows:read',
      'GET /environment': 'workflows:read',
      'POST /workflows/:workflowId/promotions/preview': 'workflows:write',
      'POST /workflows/:workflowId/promotions/publish': 'workflows:write',
      'POST /workflows/:workflowId/trigger': 'runs:write',
      'GET /runs': 'runs:read',
      'GET /stats': 'runs:read',
      'GET /stats/failures': 'runs:read',
      'GET /stats/ai-spend': 'runs:read',
      'GET /stats/ai-spend/breakdown': 'runs:read',
      'GET /stats/ai-spend/forecast': 'runs:read',
      'GET /ai/budgets': 'runs:read',
      'PUT /ai/budgets': 'no_key',
      'DELETE /ai/budgets': 'no_key',
      'GET /ai/spend-anomalies': 'runs:read',
      'POST /ai/spend-anomalies/:id/acknowledge': 'no_key',
      'GET /ai/insights': 'runs:read',
      'GET /ai/insights/digests': 'runs:read',
      'GET /stats/workflows': 'runs:read',
      'GET /templates': 'workflows:read',
      'GET /templates/:templateId': 'workflows:read',
      'GET /templates/:templateId/thumbnail': 'workflows:read',
      'POST /templates/:templateId/simulate': 'workflows:read',
      'POST /templates/:templateId/instantiate': 'workflows:write',
      'GET /examples': 'workflows:read',
      'POST /examples': 'workflows:write',
      'DELETE /examples': 'workflows:write',
      'POST /workflows/:workflowId/template-preview': 'workflows:write',
      'GET /workspace-templates': 'workflows:read',
      'POST /workspace-templates': 'workflows:write',
      'GET /workspace-templates/:templateId': 'workflows:read',
      'DELETE /workspace-templates/:templateId': 'workflows:write',
      'GET /events': 'runs:read',
      'GET /runs/:runId': 'runs:read',
      'GET /runs/:runId/approval-receipts': 'runs:read',
      'GET /runs/:runId/steps/:stepSeq': 'runs:read',
      'GET /runs/:runId/steps/:stepSeq/retries': 'runs:read',
      'GET /runs/:runId/version': 'runs:read',
      'GET /runs/:runId/wait-reason': 'runs:read',
      'POST /runs/:runId/cancel': 'runs:write',
      'POST /runs/:runId/acknowledge': 'runs:write',
      'GET /runs/:runId/rerun/preview': 'runs:write',
      'POST /runs/:runId/rerun': 'runs:write',
      'GET /runs/:runId/recover': 'runs:write',
      'POST /runs/:runId/recover': 'runs:write',
      'POST /bulk-actions/cancel': 'runs:write',
      'POST /bulk-actions/rerun': 'runs:write',
      'GET /bulk-actions/:bulkActionId': 'runs:read',
      'POST /bulk-actions/:bulkActionId/stop': 'runs:write',
      'POST /wait-events': 'runs:write',
      'POST /waitpoints/:waitpointId/complete': 'runs:write',
      'GET /approvals': 'approvals:read',
      'GET /approvals/decisions': 'approvals:read',
      'GET /approvals/decisions/export': 'approvals:read',
      'GET /approvals/sla': 'approvals:read',
      'GET /approvals/stats': 'approvals:read',
      'GET /approvals/:approvalId': 'approvals:read',
      'POST /approvals/email-links/preview': 'approvals:read',
      'POST /approvals/email-links/confirm': 'approvals:read',
      'POST /approvals/:approvalId/approve': 'approvals:decide',
      'POST /approvals/:approvalId/reject': 'approvals:decide',
      'GET /approvals/:approvalId/votes': 'approvals:read',
      'GET /workflows/:workflowId/approval-policies': 'workflows:read',
      'PUT /workflows/:workflowId/approval-policies/:nodeId': 'workflows:write',
      'POST /workflows/:workflowId/approval-policies/:nodeId/preview': 'workflows:write',
      'GET /workflows/:workflowId/reviews': 'workflows:read',
      'POST /workflows/:workflowId/reviews': 'workflows:write',
      'POST /workflows/:workflowId/reviews/:reviewId/approve': 'workflows:write',
      'POST /workflows/:workflowId/reviews/:reviewId/request-changes': 'workflows:write',
      'POST /workflows/:workflowId/reviews/:reviewId/withdraw': 'workflows:write',
      'GET /workflows/:workflowId/reviews/:reviewId/comments': 'workflows:read',
      'POST /workflows/:workflowId/reviews/:reviewId/comments': 'workflows:write',
      'GET /workflows/:workflowId/retry-policies': 'workflows:read',
      'PUT /workflows/:workflowId/retry-policies/:nodeId': 'workflows:write',
      'GET /workflows/:workflowId/git-source': 'workflows:read',
      'PUT /workflows/:workflowId/git-source': 'workflows:write',
      'DELETE /workflows/:workflowId/git-source': 'workflows:write',
      'GET /workflows/:workflowId/secret-bindings': 'workflows:read',
      'PUT /workflows/:workflowId/secret-bindings/:tenant': 'no_key',
      'POST /api-keys': 'no_key',
      'GET /api-keys': 'no_key',
      'GET /api-keys/:keyId': 'no_key',
      'POST /api-keys/:keyId/revoke': 'no_key',
      'PUT /secrets/:name': 'no_key',
      'GET /secrets': 'no_key',
      'GET /secrets/:name': 'no_key',
      'POST /secrets/:name/versions/:version/revoke': 'no_key',
      'PUT /connections/:name': 'no_key',
      'GET /connections': 'no_key',
      'GET /connections/:name': 'no_key',
      'POST /connections/:name/disable': 'no_key',
      'POST /connections/:name/enable': 'no_key',
      'POST /connections/:name/check': 'no_key',
      'GET /connections/:name/usage': 'no_key',
      'POST /connections/:name/consent': 'no_key',
      'GET /connections/oauth/callback': 'no_key',
      'POST /connections/:name/disconnect': 'no_key',
      'POST /slack/links/preview': 'no_key',
      'POST /slack/links': 'no_key',
      'GET /slack/links': 'no_key',
      'DELETE /slack/links/:teamId/:slackUserId': 'no_key',
      'POST /teams/links/preview': 'no_key',
      'POST /teams/links': 'no_key',
      'GET /teams/links': 'no_key',
      'DELETE /teams/links/:tenantId/:aadObjectId': 'no_key',
      'GET /teams/conversations': 'no_key',
      'POST /webhooks': 'no_key',
      'GET /webhooks': 'no_key',
      'GET /webhooks/:webhookId': 'no_key',
      'PATCH /webhooks/:webhookId': 'no_key',
      'DELETE /webhooks/:webhookId': 'no_key',
      'POST /webhooks/:webhookId/rotate-secret': 'no_key',
      'GET /webhooks/:webhookId/deliveries': 'no_key',
      'POST /webhooks/:webhookId/deliveries/:deliveryId/redeliver': 'no_key',
      'POST /webhooks/:webhookId/test': 'no_key',
      'GET /audit-events': 'no_key',
      'GET /audit-events/verify': 'no_key',
      'GET /audit-events/export': 'no_key',
      'GET /org/audit-events': 'no_key',
      'GET /org/audit-events/export': 'no_key',
      'GET /security/posture': 'no_key',
      'GET /security/acceptances': 'no_key',
      'POST /security/acceptances': 'settings:manage',
      'POST /security/acceptances/:acceptanceId/revoke': 'settings:manage',
      'GET /workspace/setup': NO_KEY,
      'PUT /workspace/setup': NO_KEY,
      'GET /workspace/members': 'no_key',
      'PATCH /workspace/members/:userId': 'no_key',
      'DELETE /workspace/members/:userId': 'no_key',
      'POST /workspace/invites': 'no_key',
      'GET /ai/requests': 'no_key',
      'GET /ai/connections': 'no_key',
      'GET /ai/connections/health': 'no_key',
      'POST /ai/connections': 'no_key',
      'POST /ai/connections/:connectionId/test': 'no_key',
      'PUT /ai/connections/:connectionId/enabled': 'no_key',
      'GET /ai/connections/:connectionId/models': 'no_key',
      'GET /ai/connections/:connectionId/keys': 'no_key',
      'POST /ai/connections/:connectionId/keys': 'no_key',
      'POST /ai/connections/:connectionId/keys/:keyId/revoke': 'no_key',
      'GET /ai/routes': 'no_key',
      'GET /ai/routes/:alias': 'no_key',
      'POST /ai/routes/:alias': 'no_key',
      'POST /ai/routes/:alias/retire': 'no_key',
      'POST /ai/routes/:alias/test': 'no_key',
      'GET /ai/eval-suites': 'workflows:read',
      'GET /ai/eval-suites/:name': 'workflows:read',
      'GET /ai/eval-suites/:name/versions': 'workflows:read',
      'GET /ai/eval-suites/:name/versions/:version': 'workflows:read',
      'POST /ai/eval-suites/:name': 'workflows:write',
      'POST /ai/eval-suites/:name/runs': 'workflows:write',
      // REQ-500: a suite's schedule reads like the suite and saves like it.
      'GET /ai/eval-suites/:name/schedule': 'workflows:read',
      'PUT /ai/eval-suites/:name/schedule': 'workflows:write',
      'DELETE /ai/eval-suites/:name/schedule': 'workflows:write',
      'GET /ai/eval-runs': 'workflows:read',
      'GET /knowledge-bases': 'workflows:read',
      'POST /knowledge-bases': 'workflows:write',
      'GET /knowledge-bases/:name': 'workflows:read',
      'DELETE /knowledge-bases/:name': 'workflows:write',
      'GET /knowledge-bases/:name/documents': 'workflows:read',
      'POST /knowledge-bases/:name/documents': 'workflows:write',
      'DELETE /knowledge-bases/:name/documents/:id': 'workflows:write',
      'GET /ai/eval-runs/:id': 'workflows:read',
      // REQ-501: comparing two runs reads them.
      'GET /ai/eval-runs/:id/compare': 'workflows:read',
      'POST /ai/eval-runs/:id/cancel': 'workflows:write',
      'GET /ai/run-key': 'no_key',
      'POST /ai/run-key': 'no_key',
      'GET /ai/default-route': 'no_key',
      'PUT /ai/default-route': 'no_key',
      // REQ-501: route gates sit beside the routes they gate, sessions only.
      'GET /ai/route-gates': 'no_key',
      'PUT /ai/route-gates': 'no_key',
      'GET /ai/gateway-keys': 'no_key',
      'POST /ai/gateway-keys': 'no_key',
      'POST /ai/gateway-keys/:keyId/revoke': 'no_key',
      'GET /ai/capture': 'no_key',
      'PUT /ai/capture': 'no_key',
      'GET /ai/requests/:requestId/content': 'no_key',
      'GET /ai/prompts': 'no_key',
      'GET /ai/prompts/:name': 'no_key',
      'POST /ai/prompts/:name': 'workflows:write',
      'GET /settings/runtime': 'settings:manage',
      'GET /settings/limits': 'settings:manage',
      'GET /settings/export': 'settings:manage',
      'POST /settings/import': 'settings:manage',
      'GET /settings/runtime/:key': 'settings:manage',
      'PUT /settings/runtime/:key': 'settings:manage',
      'GET /settings/runtime/:key/history': 'settings:manage',
      'POST /settings/runtime/:key/rollback': 'settings:manage',
      'POST /settings/runtime/rollback': 'settings:manage',
      'PUT /settings/org/:key': 'no_key',
      'GET /settings/retention': 'no_key',
      'PUT /settings/retention': 'no_key',
      'GET /settings/access': 'no_key',
      'PUT /settings/access': 'no_key',
      'POST /runs/:runId/erase': 'no_key',
      'POST /data/erasure': 'no_key',
      'GET /admin/features': 'no_key',
      'GET /billing': 'no_key',
      'POST /billing/checkout': 'no_key',
      'POST /billing/portal': 'no_key',
      'GET /billing/prices': 'no_key',
      'POST /billing/preview': 'no_key',
      'POST /billing/change': 'no_key',
    });
  });

  it('REQ-213: a route acting on one workflow, run or approval names it in its path', () => {
    for (const [route, p] of Object.entries(ROUTE_PERMISSIONS)) {
      const param = {
        workspace: null,
        workflow: ':workflowId',
        run: ':runId',
        approval: ':approvalId',
        runs: null,
      }[p.target];
      if (param !== null) expect(route, route).toContain(param);
    }
  });

  it('REQ-212: under graded the key routes are not registered, so the route set is the v1 one', async () => {
    const api = await platformRoutesFor({});
    const res = await api.inject({
      method: 'GET',
      url: '/api-keys',
      headers: { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` },
    });
    await api.close();
    expect(api.routes.filter((r) => r.includes('/api-keys'))).toEqual([]);
    expect(res.statusCode).toBe(404);
  });

  it('REQ-368: preview is registered only in production and is hidden from the demo token', async () => {
    const graded = await platformRoutesFor({});
    const production = await platformRoutesFor({
      RELAY_PROFILE: 'production',
      RELAY_DEMO_TOKEN_DISABLED: 'false',
    });
    try {
      const route = 'GET /runs/:runId/rerun/preview';
      expect(graded.routes).not.toContain(route);
      expect(production.routes).toContain(route);
      for (const api of [graded, production]) {
        const res = await api.inject({
          method: 'GET',
          url: '/runs/run_source/rerun/preview',
          headers: { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` },
        });
        expect(res.statusCode).toBe(404);
        expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('not_found');
      }
    } finally {
      await Promise.all([graded.close(), production.close()]);
    }
  });

  it('REQ-581: both recovery routes return 404 in graded and with production admission off', async () => {
    const profiles = await Promise.all([
      platformRoutesFor({}),
      platformRoutesFor({ RELAY_PROFILE: 'production' }),
    ]);
    try {
      for (const api of profiles) {
        for (const method of ['GET', 'POST'] as const) {
          expect(
            (
              await api.inject({
                method,
                url: '/runs/run_disabled/recover',
                ...(method === 'POST' ? { payload: { confirm: true } } : {}),
              })
            ).statusCode,
          ).toBe(404);
        }
      }
    } finally {
      await Promise.all(profiles.map((api) => api.close()));
    }
  });

  it('REQ-212: a key lookup that loses the database answers 503 database_unavailable', async () => {
    const api = await platformRoutesFor({ RELAY_PROFILE: 'production' });
    const res = await api.inject({
      method: 'GET',
      url: '/runs',
      headers: { authorization: `Bearer ${mintApiKey('test').key}` },
    });
    await api.close();
    expect(res.statusCode).toBe(503);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_unavailable');
  });

  it('REQ-338: an editor session simulates on the routed model through the wired api; a key and a viewer are refused', async () => {
    const env = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      RELAY_SANDBOX_LIVE_AI: 'true',
      RELAY_DEMO_TOKEN_DISABLED: 'false',
      RELAY_RATE_LIMITS: 'false',
      AI_GATEWAY_ADMIN_URL: 'http://127.0.0.1:9',
      AI_GATEWAY_ADMIN_TOKEN: randomUUID(),
    };
    const route = vi.fn<GatewayAdmin['route']>().mockResolvedValue({
      kind: 'ok',
      body: {
        alias: 'triage',
        ok: true,
        status: 200,
        latencyMs: 30,
        connectionId: 'conn_1',
        model: 'gpt-4.1-mini-2025-04-14',
        fallback: false,
        text: '{"label":"spam"}',
        finishReason: 'stop',
        usage: { prompt: 80, completion: 6 },
      },
    });
    const gateway: GatewayAdmin = {
      connection: vi.fn(),
      listRequests: vi.fn(),
      mintRunKey: vi.fn(),
      getCapture: vi.fn(),
      setCapture: vi.fn(),
      removeCapture: vi.fn(),
      getContent: vi.fn(),
      gatewayKey: vi.fn(),
      route,
    };
    const as = (role: 'viewer' | 'editor') => ({
      sessions: {
        find: () => Promise.resolve({ sessionId: 'session', userId: 'user' }),
        touch: () => undefined,
      },
      access: {
        workspaceId: 'ws_default',
        accessOf: () => Promise.resolve({ role, grants: new Map(), caps: new Map() }),
        workflowOf: () => Promise.resolve(null),
      },
      apiKeys: {
        env: 'test' as const,
        servedWorkspaceId: 'ws_default',
        find: () =>
          Promise.resolve({ id: 'key_1', workspaceId: 'ws_default', scopes: [...API_KEY_SCOPES] }),
        touch: () => undefined,
      },
    });
    const editor = await platformRoutesFor(env, as('editor'), gateway);
    const viewer = await platformRoutesFor(env, as('viewer'), gateway);
    const session = { cookie: `__Host-relay_session=${'s'.repeat(43)}`, 'x-relay-csrf': '1' };
    const payload = {
      definition: {
        id: 'wf_live',
        name: 'live',
        trigger: { type: 'manual' },
        entry: 'label',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 10_000 },
        ai_routes: { label: 'triage' },
        nodes: [
          {
            id: 'label',
            type: 'ai',
            next: null,
            params: {
              prompt: 'Label it',
              output_schema: {
                type: 'object',
                properties: { label: { type: 'string', enum: ['spam', 'ham'] } },
                required: ['label'],
              },
            },
          },
        ],
      },
    };
    const request = { method: 'POST' as const, url: '/sandbox/simulate/live', payload };
    try {
      const res = await editor.inject({ ...request, headers: session });
      expect(res.statusCode).toBe(200);
      const lines = res.body
        .trimEnd()
        .split('\n')
        .map((line) => SimulationEvent.parse(JSON.parse(line)));
      expect(lines[0]).toMatchObject({
        node_id: 'label',
        status: 'succeeded',
        output: { label: 'spam' },
      });
      expect(lines.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
      expect(route).toHaveBeenCalledWith(
        'ws_default',
        expect.objectContaining({ operation: 'complete', alias: 'triage' }),
      );
      route.mockClear();
      const key = { authorization: `Bearer ${mintApiKey('test').key}` };
      expect((await editor.inject({ ...request, headers: key })).statusCode).toBe(403);
      expect((await viewer.inject({ ...request, headers: session })).statusCode).toBe(403);
      const demo = { authorization: `Bearer ${ENV.RELAY_DEMO_TOKEN}` };
      expect((await editor.inject({ ...request, headers: demo })).statusCode).toBe(403);
      expect(route).not.toHaveBeenCalled();
    } finally {
      await Promise.all([editor.close(), viewer.close()]);
    }
  });

  it('REQ-338: a live simulation is an editor session action that no key can take', () => {
    expect(ROUTE_PERMISSIONS['POST /sandbox/simulate/live']).toEqual({
      action: 'ai:simulate',
      target: 'workspace',
    });
    expect(ROUTE_SCOPES['POST /sandbox/simulate/live']).toBe(NO_KEY);
    // The plain simulation stays open to read-scoped keys, as before.
    expect(ROUTE_SCOPES['POST /sandbox/simulate']).toBe('workflows:read');
  });

  it('REQ-212, REQ-223, REQ-215b, REQ-237, REQ-267, REQ-446, REQ-419, REQ-460, REQ-466, REQ-417: no key can call a key management, secrets, connection, audit, webhook, retention, AI request log or AI budget change route', () => {
    expect(
      Object.entries(ROUTE_SCOPES)
        .filter(([, scope]) => scope === NO_KEY)
        .map(([route]) => route)
        .sort(),
    ).toEqual(
      [
        'GET /organization',
        'PATCH /organization',
        'GET /workspace',
        'PATCH /workspace',
        'GET /projects',
        'POST /projects',
        'PATCH /projects/:projectId',
        'DELETE /projects/:projectId',
        'GET /projects/:projectId/grants',
        'PUT /projects/:projectId/grants/:userId',
        'DELETE /projects/:projectId/grants/:userId',
        'PUT /workflows/:workflowId/project',
        'PUT /settings/org/:key',
        'GET /api-keys',
        'GET /api-keys/:keyId',
        'POST /api-keys',
        'POST /api-keys/:keyId/revoke',
        'GET /secrets',
        'GET /secrets/:name',
        'POST /secrets/:name/versions/:version/revoke',
        'PUT /secrets/:name',
        'PUT /workflows/:workflowId/secret-bindings/:tenant',
        'GET /connections',
        'GET /connections/:name',
        'PUT /connections/:name',
        'POST /connections/:name/disable',
        'POST /connections/:name/enable',
        'POST /connections/:name/check',
        'GET /connections/:name/usage',
        'POST /connections/:name/consent',
        'GET /connections/oauth/callback',
        'POST /connections/:name/disconnect',
        'POST /slack/links/preview',
        'POST /slack/links',
        'GET /slack/links',
        'DELETE /slack/links/:teamId/:slackUserId',
        'POST /teams/links/preview',
        'POST /teams/links',
        'GET /teams/links',
        'DELETE /teams/links/:tenantId/:aadObjectId',
        'GET /teams/conversations',
        'POST /ops/client-errors',
        'GET /audit-events',
        'GET /audit-events/verify',
        'GET /audit-events/export',
        'GET /org/audit-events',
        'GET /org/audit-events/export',
        'GET /security/posture',
        'GET /security/acceptances',
        'GET /ai/requests',
        'GET /ai/connections',
        'GET /ai/connections/health',
        'POST /ai/connections',
        'POST /ai/connections/:connectionId/test',
        'PUT /ai/connections/:connectionId/enabled',
        'GET /ai/connections/:connectionId/models',
        'GET /ai/connections/:connectionId/keys',
        'POST /ai/connections/:connectionId/keys',
        'POST /ai/connections/:connectionId/keys/:keyId/revoke',
        'GET /ai/routes',
        'GET /ai/routes/:alias',
        'POST /ai/routes/:alias',
        'POST /ai/routes/:alias/retire',
        'POST /ai/routes/:alias/test',
        'POST /sandbox/simulate/live',
        'GET /addons',
        'POST /addons/compile',
        'POST /addons/chat',
        'GET /ai/run-key',
        'POST /ai/run-key',
        'GET /ai/default-route',
        'PUT /ai/default-route',
        'GET /ai/route-gates',
        'PUT /ai/route-gates',
        'GET /ai/gateway-keys',
        'POST /ai/gateway-keys',
        'POST /ai/gateway-keys/:keyId/revoke',
        'GET /ai/capture',
        'PUT /ai/capture',
        'GET /ai/requests/:requestId/content',
        'GET /ai/prompts',
        'GET /ai/prompts/:name',
        'PUT /ai/budgets',
        'DELETE /ai/budgets',
        'POST /ai/spend-anomalies/:id/acknowledge',
        'POST /webhooks',
        'GET /webhooks',
        'GET /webhooks/:webhookId',
        'PATCH /webhooks/:webhookId',
        'DELETE /webhooks/:webhookId',
        'POST /webhooks/:webhookId/rotate-secret',
        'GET /webhooks/:webhookId/deliveries',
        'POST /webhooks/:webhookId/deliveries/:deliveryId/redeliver',
        'POST /webhooks/:webhookId/test',
        'GET /workspace/setup',
        'PUT /workspace/setup',
        'GET /workspace/members',
        'PATCH /workspace/members/:userId',
        'DELETE /workspace/members/:userId',
        'POST /workspace/invites',
        'GET /settings/retention',
        'PUT /settings/retention',
        'GET /settings/access',
        'PUT /settings/access',
        'POST /runs/:runId/erase',
        'POST /data/erasure',
        'GET /admin/features',
        'GET /billing',
        'POST /billing/checkout',
        'POST /billing/portal',
        'GET /billing/prices',
        'POST /billing/preview',
        'POST /billing/change',
      ].sort(),
    );
  });

  it('REQ-212: HEAD needs the GET scope and an unknown route has none', () => {
    expect(scopeFor('HEAD', '/runs')).toBe('runs:read');
    expect(scopeFor('DELETE', '/runs')).toBeNull();
    expect(scopeFor('GET', undefined)).toBeNull();
  });

  it("REQ-212, REQ-446: the table's CHECK lists the contract scopes, in order", () => {
    const sql = readFileSync(
      new URL(
        '../../../../../packages/db/migrations/0039_api_key_settings_scope.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const list = /scopes <@ ARRAY\[([^\]]+)\]/.exec(sql)?.[1];
    expect(list?.match(/'[^']+'/g)?.map((s) => s.slice(1, -1))).toEqual([...API_KEY_SCOPES]);
  });
});
