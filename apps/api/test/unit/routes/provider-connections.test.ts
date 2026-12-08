import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { flagOn, resolveProfile } from '@relay/contract';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { can } from '../../../src/lib/permissions.js';
import { createGatewayAdmin } from '../../../src/lib/gateway-admin-client.js';
import { providerConnectionRoutes } from '../../../src/routes/provider-connection-routes.js';
import { permissionFor } from '../../../src/routes/route-scopes.js';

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
});
