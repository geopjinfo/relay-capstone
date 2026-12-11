import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { pino } from 'pino';
import { flagOn, resolveProfile } from '@relay/contract';
import { UpstreamError } from '@relay/engine';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { can } from '../../../src/lib/permissions.js';
import { createGatewayAdmin } from '../../../src/adapters/gateway-admin-client.js';
import {
  connectionLogReason,
  providerConnectionRoutes,
  type ConnectionLogReason,
} from '../../../src/routes/provider-connection-routes.js';
import { permissionFor } from '../../../src/routes/route-scopes.js';
import type {
  ConnectionAnswer,
  ConnectionRequest,
  ConnectionUnavailableReason,
} from '../../../src/adapters/gateway-admin-client.js';
import type { AccessResolver } from '../../../src/lib/permissions.js';
import { hashSessionToken, type SessionVerifier } from '../../../src/lib/session-token.js';

describe('provider connection permission', () => {
  it('REQ-411: documents session-only security for every provider connection operation', async () => {
    const app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_PROFILE: 'production',
        RELAY_API_KEYS: 'false',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RELAY_DEMO_TOKEN: 't'.repeat(43),
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [
          providerConnectionRoutes(
            { connection: vi.fn() },
            { record: vi.fn(), outcomeUnknown: vi.fn() },
          ),
        ],
        publicRoutes: [],
      },
    );
    try {
      await app.ready();
      const paths = app.swagger().paths;
      expect(paths?.['/ai/connections']?.get?.security).toEqual([{ session: [] }]);
      expect(paths?.['/ai/connections']?.post?.security).toEqual([{ session: [] }]);
      expect(paths?.['/ai/connections/{connectionId}/test']?.post?.security).toEqual([
        { session: [] },
      ]);
      expect(paths?.['/ai/connections/{connectionId}/enabled']?.put?.security).toEqual([
        { session: [] },
      ]);
    } finally {
      await app.close();
    }
  });

  it('REQ-411: only workspace admins and owners can manage connections and API keys cannot', () => {
    const permission = permissionFor('POST', '/ai/connections');
    expect(permission).toEqual({ action: 'provider_connections:manage', target: 'workspace' });
    expect(permissionFor('GET', '/ai/connections')).toEqual(permission);
    expect(permissionFor('PUT', '/ai/connections/:connectionId/enabled')).toEqual(permission);
    expect(permissionFor('POST', '/ai/connections/:connectionId/test')).toEqual(permission);
    const workspace = { workspaceId: 'ws_default' };
    const session = {
      kind: 'session' as const,
      sessionId: 'session',
      userId: 'user',
      ...workspace,
      grants: new Map(),
      caps: new Map(),
    };
    for (const role of ['viewer', 'approver', 'editor', 'admin', 'owner'] as const) {
      expect(can({ ...session, role }, 'provider_connections:manage', workspace)).toBe(
        role === 'admin' || role === 'owner',
      );
    }
    expect(
      can(
        { kind: 'api_key', keyId: 'key', scopes: ['settings:manage'], ...workspace },
        'provider_connections:manage',
        workspace,
      ),
    ).toBe(false);
  });

  it('REQ-411: the typed flag is opt-in and graded refuses it', () => {
    const defaults = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(defaults.ok && flagOn(defaults.flags, 'RELAY_PROVIDER_CONNECTIONS')).toBe(false);
    const graded = resolveProfile({ RELAY_PROFILE: 'graded' }, 'api');
    expect(graded.ok && graded.flags.map((flag) => flag.name)).not.toContain(
      'RELAY_PROVIDER_CONNECTIONS',
    );
    expect(
      resolveProfile({ RELAY_PROFILE: 'graded', RELAY_PROVIDER_CONNECTIONS: 'true' }, 'api').ok,
    ).toBe(false);
  });

  it('REQ-411: keeps both secrets off untrusted HTTP transports', async () => {
    const adminUrl = 'http://prism-lite:8090';
    const settings = { adminUrl, adminToken: randomUUID(), timeoutMs: 300 };
    const workspace = 'ws_default';
    const input = {
      provider: 'example',
      baseUrl: 'https://provider.example.com',
      models: ['chat'],
      apiKey: randomUUID(),
    };
    const exchange = vi.spyOn(clients, 'exchange').mockResolvedValue({
      headers: {},
      tooLarge: false,
      unparsedJson: false,
      status: 200,
      body: {},
    });
    try {
      const gateway = createGatewayAdmin(settings);
      await expect(
        gateway.connection(workspace, { operation: 'register', input }),
      ).resolves.toEqual({
        kind: 'unavailable',
        reason: 'insecure_admin_transport',
      });
      await expect(gateway.listRequests({})).resolves.toMatchObject({ kind: 'unavailable' });
      expect(exchange).not.toHaveBeenCalled();

      const trusted = createGatewayAdmin({ ...settings, trustedLocalOrigin: adminUrl });
      await expect(
        trusted.connection(workspace, { operation: 'register', input }),
      ).resolves.toMatchObject({
        kind: 'ok',
      });
      expect(exchange).toHaveBeenCalledOnce();
      exchange.mockResolvedValueOnce({
        headers: {},
        tooLarge: false,
        unparsedJson: false,
        status: 400,
        body: { error: { code: 'connection_limit', message: input.apiKey } },
      });
      await expect(
        trusted.connection(workspace, { operation: 'register', input }),
      ).resolves.toEqual({
        kind: 'connection_limit',
      });
    } finally {
      exchange.mockRestore();
    }
  });

  it('REQ-411: a connection call the gateway cannot answer carries a reason code (#464)', async () => {
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken: randomUUID(), timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false, body: {} };
    const list = () => gateway.connection('ws_default', { operation: 'list' });
    try {
      exchange.mockRejectedValueOnce(
        new UpstreamError('upstream_timeout', 'transient', 'upstream call timed out'),
      );
      await expect(list()).resolves.toEqual({ kind: 'unavailable', reason: 'upstream_timeout' });
      exchange.mockResolvedValueOnce({ ...response, status: 502 });
      await expect(list()).resolves.toEqual({ kind: 'unavailable', reason: 'status_502' });
      exchange.mockResolvedValueOnce({ ...response, status: 200, tooLarge: true });
      await expect(list()).resolves.toEqual({ kind: 'unavailable', reason: 'response_too_large' });
      exchange.mockResolvedValueOnce({ ...response, status: 200, unparsedJson: true });
      await expect(list()).resolves.toEqual({ kind: 'unavailable', reason: 'unparsed_json' });
      // Anything but a transport failure is a bug, so it fails loudly instead of reading as down.
      exchange.mockRejectedValueOnce(new TypeError('bug'));
      await expect(list()).rejects.toThrow('provider connection request failed');
      // The error handler logs causes in full, so the thrown error keeps only the class name.
      exchange.mockRejectedValueOnce(new TypeError('connect ECONNREFUSED 10.0.3.7:8090'));
      const thrown: unknown = await list().catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toHaveProperty('cause');
      expect(String(thrown)).toContain('TypeError');
      expect(String(thrown)).not.toContain('10.0.3.7');
    } finally {
      exchange.mockRestore();
    }
  });

  it('REQ-411: proxies probes and toggles to the selected workspace without forwarding upstream errors', async () => {
    const workspaceId = randomUUID();
    const id = randomUUID();
    const adminToken = randomUUID();
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken, timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false };
    const url = `${adminUrl}/admin/workspaces/${workspaceId}/connections/${id}`;
    const headers = { authorization: `Bearer ${adminToken}` };
    try {
      exchange.mockResolvedValueOnce({ ...response, status: 200, body: { ok: true } });
      expect(await gateway.connection(workspaceId, { operation: 'test', id })).toEqual({
        kind: 'ok',
        body: { ok: true },
      });
      expect(exchange).toHaveBeenLastCalledWith(
        { method: 'POST', url: `${url}/test`, headers },
        expect.objectContaining({ timeoutMs: 300 }),
      );
      exchange.mockResolvedValueOnce({ ...response, status: 404, body: adminToken });
      expect(
        await gateway.connection(workspaceId, { operation: 'setEnabled', id, enabled: false }),
      ).toEqual({ kind: 'not_found' });
      expect(exchange).toHaveBeenLastCalledWith(
        { method: 'PUT', url: `${url}/enabled`, headers, json: { enabled: false } },
        expect.objectContaining({ timeoutMs: 300 }),
      );
    } finally {
      exchange.mockRestore();
    }
  });

  it('REQ-421: the health read is a session-only admin route that proxies the workspace and checks the shape', async () => {
    expect(permissionFor('GET', '/ai/connections/health')).toEqual({
      action: 'provider_connections:manage',
      target: 'workspace',
    });
    const workspaceId = randomUUID();
    const adminToken = randomUUID();
    const adminUrl = 'https://gateway.example.com';
    const gateway = createGatewayAdmin({ adminUrl, adminToken, timeoutMs: 300 });
    const exchange = vi.spyOn(clients, 'exchange');
    const response = { headers: {}, tooLarge: false, unparsedJson: false };
    const body = {
      breaker: true,
      windowMs: 300_000,
      connections: [
        {
          connectionId: randomUUID(),
          state: 'open',
          consecutiveFailures: 5,
          retryInMs: 12_000,
          window: { calls: 9, failures: 6, errorRate: 6 / 9, p50Ms: 120, p95Ms: 900 },
        },
      ],
    };
    try {
      exchange.mockResolvedValueOnce({ ...response, status: 200, body });
      expect(await gateway.connection(workspaceId, { operation: 'health' })).toEqual({
        kind: 'ok',
        body,
      });
      expect(exchange).toHaveBeenLastCalledWith(
        {
          method: 'GET',
          url: `${adminUrl}/admin/workspaces/${workspaceId}/connections/health`,
          headers: { authorization: `Bearer ${adminToken}` },
        },
        expect.objectContaining({ timeoutMs: 300 }),
      );
      expect(clients.ProviderConnectionHealthList.safeParse(body).success).toBe(true);
      // A gateway without the route is a misconfiguration, not a missing connection.
      exchange.mockResolvedValueOnce({
        ...response,
        status: 404,
        body: { error: { code: 'not_found' } },
      });
      expect(await gateway.connection(workspaceId, { operation: 'health' })).toEqual({
        kind: 'unavailable',
        reason: 'status_404',
      });
      // The read takes no input, so a 400 is the gateway's fault too, never the caller's.
      exchange.mockResolvedValueOnce({
        ...response,
        status: 400,
        body: { error: { code: 'invalid_request' } },
      });
      expect(await gateway.connection(workspaceId, { operation: 'health' })).toEqual({
        kind: 'unavailable',
        reason: 'status_400',
      });
    } finally {
      exchange.mockRestore();
    }

    const app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_PROFILE: 'production',
        RELAY_API_KEYS: 'false',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RELAY_DEMO_TOKEN: 't'.repeat(43),
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [
          providerConnectionRoutes(
            { connection: vi.fn() },
            { record: vi.fn(), outcomeUnknown: vi.fn() },
          ),
        ],
        publicRoutes: [],
      },
    );
    try {
      await app.ready();
      expect(app.swagger().paths?.['/ai/connections/health']?.get?.security).toEqual([
        { session: [] },
      ]);
    } finally {
      await app.close();
    }
  });

  it('REQ-421: the health route reads the session workspace and never passes on a bad gateway answer', async () => {
    const token = 's'.repeat(43);
    const demoToken = 't'.repeat(43);
    const cookie = { cookie: `__Host-relay_session=${token}`, 'x-relay-csrf': '1' };
    const sessions: SessionVerifier = {
      find: (hash) =>
        Promise.resolve(
          hash.equals(hashSessionToken(token)) ? { sessionId: 'ses_1', userId: 'usr_1' } : null,
        ),
      touch: () => undefined,
    };
    const access: AccessResolver = {
      workspaceId: 'ws_health',
      accessOf: () => Promise.resolve({ role: 'admin', grants: new Map(), caps: new Map() }),
      workflowOf: () => Promise.resolve(null),
    };
    const healthy = { breaker: false, windowMs: 300_000, connections: [] };
    const answers: ConnectionAnswer[] = [];
    const lines: string[] = [];
    const connection = vi.fn<
      (workspaceId: string, request: ConnectionRequest) => Promise<ConnectionAnswer>
    >(() =>
      Promise.resolve(answers.shift() ?? { kind: 'unavailable', reason: 'upstream_timeout' }),
    );
    const app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_PROFILE: 'production',
        RELAY_API_KEYS: 'false',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RELAY_DEMO_TOKEN: demoToken,
      }),
      {
        logger: pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) }),
        platformRoutes: [
          providerConnectionRoutes({ connection }, { record: vi.fn(), outcomeUnknown: vi.fn() }),
        ],
        publicRoutes: [],
        sessions,
        access,
      },
    );
    const read = (headers: Record<string, string>) =>
      app.inject({ method: 'GET', url: '/ai/connections/health', headers });
    try {
      answers.push({ kind: 'ok', body: healthy });
      const ok = await read(cookie);
      expect(ok.statusCode).toBe(200);
      expect(JSON.parse(ok.body)).toEqual(healthy);
      expect(connection).toHaveBeenLastCalledWith('ws_health', { operation: 'health' });

      const bad: ConnectionAnswer[] = [
        { kind: 'unavailable', reason: 'upstream_network' },
        { kind: 'ok', body: { breaker: 'yes', leaked: 'gateway detail' } },
        // Any other answer kind is logged as itself, not as a bad shape (#1279).
        { kind: 'rotation_in_progress' },
      ];
      for (const answer of bad) {
        answers.push(answer);
        const failed = await read(cookie);
        expect(failed.statusCode).toBe(500);
        expect(JSON.parse(failed.body)).toMatchObject({ error: { code: 'internal_error' } });
        expect(failed.body).not.toContain('gateway detail');
      }
      // REQ-411: each failed read is logged with why the gateway's answer was unusable (#464).
      const unavailable = lines.filter((l) =>
        l.includes('provider connection request unavailable'),
      );
      expect(
        unavailable.map((l) => z.object({ reason: z.string() }).parse(JSON.parse(l)).reason),
      ).toEqual(['upstream_network', 'unexpected_shape', 'rotation_in_progress']);

      const calls = connection.mock.calls.length;
      const demo = await read({ authorization: `Bearer ${demoToken}` });
      expect(demo.statusCode).toBe(403);
      expect(connection).toHaveBeenCalledTimes(calls);
    } finally {
      await app.close();
    }
  });
});

describe('provider connection log reason', () => {
  it('REQ-411: logs every unusable gateway answer as a reason code from a closed set (#1290)', () => {
    // A reason added to the admin client fails this type check until it gets a line here.
    const literal = [
      'upstream_timeout',
      'upstream_network',
      'upstream_http',
      'response_too_large',
      'upstream_invalid_response',
      'invalid_request',
      'destination_blocked',
      'insecure_admin_transport',
      'unparsed_json',
    ] as const;
    expectTypeOf<ConnectionUnavailableReason>().toEqualTypeOf<
      (typeof literal)[number] | `status_${number}`
    >();
    expectTypeOf<ConnectionLogReason>().toEqualTypeOf<
      | ConnectionUnavailableReason
      | 'unexpected_shape'
      | 'refused'
      | 'not_found'
      | 'connection_limit'
      | 'rotation_in_progress'
      | 'key_limit'
    >();
    for (const reason of [...literal, 'status_503'] as const) {
      expect(connectionLogReason({ kind: 'unavailable', reason })).toBe(reason);
    }
    expect(connectionLogReason({ kind: 'ok', body: { leaked: 'gateway detail' } })).toBe(
      'unexpected_shape',
    );
    const kinds = [
      'refused',
      'not_found',
      'connection_limit',
      'rotation_in_progress',
      'key_limit',
    ] as const;
    for (const kind of kinds) expect(connectionLogReason({ kind })).toBe(kind);
  });
});
