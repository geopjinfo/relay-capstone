import { pino } from 'pino';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { API_KEY_SCOPES, ErrorBody, type ApiKeyEnv } from '@relay/contract';
import { buildApi, type RelayFastify, type RouteRegistrar } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { actorOf } from '../../../src/routes/auth-prehandler.js';
import type { ApiKeyVerifier } from '../../../src/lib/api-key.js';

const TOKEN = 't'.repeat(43);
const BASE = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: TOKEN,
};
const V1_401 = JSON.stringify({
  error: { code: 'unauthorized', message: 'Missing or invalid bearer token' },
});

interface StoredKey {
  id: string;
  workspaceId: string;
  scopes: string[];
}

function store(
  keys: Map<string, StoredKey>,
): ApiKeyVerifier & { lookups: number; touched: string[] } {
  const env: ApiKeyEnv = 'test';
  const touched: string[] = [];
  const v = {
    env,
    servedWorkspaceId: 'ws_default',
    lookups: 0,
    touched,
    find(hash: Buffer) {
      v.lookups++;
      return Promise.resolve(keys.get(hash.toString('hex')) ?? null);
    },
    touch(id: string) {
      v.touched.push(id);
    },
  };
  return v;
}

const routes: RouteRegistrar = (app) => {
  app.get('/runs', (req) => ({ actor: actorOf(req) ?? null }));
  app.post('/workflows/:workflowId/trigger', () => ({ ok: true }));
  app.post('/approvals/:approvalId/approve', () => ({ ok: true }));
  app.get('/ops/flags', () => ({ ok: true }));
  app.get('/not-in-the-table', () => ({ ok: true }));
  app.post('/api-keys', () => ({ ok: true }));
};

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function build(
  env: Record<string, string>,
  apiKeys?: ApiKeyVerifier,
  logger = pino({ level: 'silent' }),
): RelayFastify {
  app = buildApi(loadApiConfig({ ...BASE, ...env }), {
    logger,
    platformRoutes: [routes],
    publicRoutes: [],
    ...(apiKeys === undefined ? {} : { apiKeys }),
  });
  return app;
}

function withKey(scopes: string[], workspaceId = 'ws_default') {
  const minted = mintApiKey('test');
  const keys = new Map([
    [minted.secretSha256.toString('hex'), { id: 'key_00000001', workspaceId, scopes }],
  ]);
  return { key: minted.key, verifier: store(keys) };
}

const bearer = (v: string) => ({ authorization: `Bearer ${v}` });

describe('platform auth', () => {
  it('REQ-212: under graded a valid key is refused with the exact v1 401 and the store is never read', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const api = build({}, verifier);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(401);
    expect(res.body).toBe(V1_401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(verifier.lookups).toBe(0);
    const demo = await api.inject({ method: 'GET', url: '/runs', headers: bearer(TOKEN) });
    expect(JSON.parse(demo.body)).toEqual({ actor: { kind: 'demo_token' } });
  });

  it('REQ-212: under production a scoped key reaches its routes and is stamped as used', async () => {
    const { key, verifier } = withKey(['runs:read', 'runs:write']);
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      actor: {
        kind: 'api_key',
        keyId: 'key_00000001',
        workspaceId: 'ws_default',
        scopes: ['runs:read', 'runs:write'],
      },
    });
    const head = await api.inject({ method: 'HEAD', url: '/runs', headers: bearer(key) });
    expect(head.statusCode).toBe(200);
    const trigger = await api.inject({
      method: 'POST',
      url: '/workflows/wf_1/trigger',
      headers: bearer(key),
    });
    expect(trigger.statusCode).toBe(200);
    expect(verifier.touched).toEqual(['key_00000001', 'key_00000001', 'key_00000001']);
  });

  it('REQ-212: a key without the route scope, or on a route with no scope row, gets 403 forbidden', async () => {
    const { key, verifier } = withKey(['runs:write']);
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const approve = await api.inject({
      method: 'POST',
      url: '/approvals/apr_1/approve',
      headers: bearer(key),
    });
    expect(approve.statusCode).toBe(403);
    expect(JSON.parse(approve.body)).toEqual({
      error: { code: 'forbidden', message: 'This API key lacks the approvals:decide scope' },
    });
    const read = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(read.statusCode).toBe(403);
    const unlisted = await api.inject({
      method: 'GET',
      url: '/not-in-the-table',
      headers: bearer(key),
    });
    expect(unlisted.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(unlisted.body)).error.message).toBe(
      'API keys can not call this route',
    );
    // The demo token is not scoped; it keeps its v1 reach.
    const demo = await api.inject({
      method: 'GET',
      url: '/not-in-the-table',
      headers: bearer(TOKEN),
    });
    expect(demo.statusCode).toBe(200);
    const flags = await api.inject({ method: 'GET', url: '/ops/flags', headers: bearer(key) });
    expect(flags.statusCode).toBe(200);
  });

  it('REQ-212: junk, a bad checksum and an unknown key all get the v1 401; only a well-formed key costs a lookup', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const tampered = `${key.slice(0, -1)}${key.endsWith('a') ? 'b' : 'a'}`;
    for (const given of ['rly_test_short', tampered, mintApiKey('live').key, 'x'.repeat(43)]) {
      const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(given) });
      expect(res.statusCode, given).toBe(401);
      expect(res.body).toBe(V1_401);
    }
    expect(verifier.lookups).toBe(0);
    const unknown = await api.inject({
      method: 'GET',
      url: '/runs',
      headers: bearer(mintApiKey('test').key),
    });
    expect(unknown.body).toBe(V1_401);
    expect(verifier.lookups).toBe(1);
  });

  it('REQ-212: a key holding every scope still cannot manage keys, so it cannot mint itself more', async () => {
    const { key, verifier } = withKey([...API_KEY_SCOPES]);
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const mint = await api.inject({ method: 'POST', url: '/api-keys', headers: bearer(key) });
    expect(mint.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(mint.body)).error.code).toBe('forbidden');
    const demo = await api.inject({ method: 'POST', url: '/api-keys', headers: bearer(TOKEN) });
    expect(demo.statusCode).toBe(200);
  });

  it("REQ-212: a key from a workspace this api doesn't serve yet is refused", async () => {
    const { key, verifier } = withKey(['runs:read'], 'ws_other');
    const api = build({ RELAY_PROFILE: 'production' }, verifier);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('forbidden');
  });

  it('REQ-212: RELAY_DEMO_TOKEN_DISABLED turns the demo token away and leaves keys working', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const api = build({ RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN_DISABLED: 'true' }, verifier);
    const demo = await api.inject({ method: 'GET', url: '/runs', headers: bearer(TOKEN) });
    expect(demo.statusCode).toBe(401);
    expect(demo.body).toBe(V1_401);
    const res = await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.statusCode).toBe(200);
  });

  it('REQ-212: the access log line names the key id and never the key', async () => {
    const { key, verifier } = withKey(['runs:read']);
    const lines: Record<string, unknown>[] = [];
    const logger = pino(
      { level: 'info' },
      {
        write: (line: string) => {
          lines.push(z.record(z.string(), z.unknown()).parse(JSON.parse(line)));
        },
      },
    );
    const api = build({ RELAY_PROFILE: 'production' }, verifier, logger);
    await api.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    const done = lines.find((l) => l['msg'] === 'request completed');
    expect(done).toMatchObject({ api_key_id: 'key_00000001' });
    expect(JSON.stringify(lines)).not.toContain(key);
  });

  it('REQ-212: keys on without a key store is a build error, not an open door', () => {
    expect(() => build({ RELAY_PROFILE: 'production' })).toThrow(/API key store/);
  });
});
