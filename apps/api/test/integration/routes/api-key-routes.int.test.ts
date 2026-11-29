import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiKey, ApiKeyList, CreatedApiKey, ErrorBody } from '@relay/contract';
import { pino } from 'pino';
import { z } from 'zod';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe('/api-keys (production profile)', () => {
  let h: ApiHarness;
  // Every line the api logs, at every level, so a test can prove a key never reaches one.
  const logLines: string[] = [];
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production' },
      logger: pino({ level: 'trace' }, { write: (line: string) => logLines.push(line) }),
    });
  });
  afterAll(async () => {
    await h.close();
  });

  async function create(body: unknown) {
    return h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: JSON_AUTH,
      payload: JSON.stringify(body),
    });
  }

  it('REQ-212: create returns the key once, uncached; the key works, and list and get never show it', async () => {
    const res = await create({ name: 'ci', scopes: ['runs:read', 'runs:read'] });
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const made = CreatedApiKey.parse(JSON.parse(res.body));
    expect(made).toMatchObject({
      name: 'ci',
      scopes: ['runs:read'],
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
    });
    expect(made.key.startsWith(made.prefix)).toBe(true);

    const runs = await h.app.inject({ method: 'GET', url: '/runs', headers: bearer(made.key) });
    expect(runs.statusCode).toBe(200);

    const list = await h.app.inject({ method: 'GET', url: '/api-keys', headers: AUTH });
    const listed = ApiKeyList.parse(JSON.parse(list.body)).api_keys;
    expect(listed.map((k) => k.id)).toContain(made.id);
    expect(list.body).not.toContain(made.key);
    const one = await h.app.inject({ method: 'GET', url: `/api-keys/${made.id}`, headers: AUTH });
    expect(ApiKey.parse(JSON.parse(one.body)).id).toBe(made.id);
    expect(one.body).not.toContain(made.key);
    // The create, the use and the reads all logged; none of those lines carries the key.
    expect(logLines.some((l) => l.includes(made.id))).toBe(true);
    expect(logLines.join('\n')).not.toContain(made.key);
  });

  it('REQ-212: revoke ends the key at once, twice is fine, and an unknown id is 404', async () => {
    const made = CreatedApiKey.parse(
      JSON.parse((await create({ name: 'temp', scopes: ['runs:read'] })).body),
    );
    const revoke = () =>
      h.app.inject({ method: 'POST', url: `/api-keys/${made.id}/revoke`, headers: JSON_AUTH });
    const first = await revoke();
    expect(first.statusCode).toBe(200);
    expect(ApiKey.parse(JSON.parse(first.body)).revoked_at).not.toBeNull();
    expect((await revoke()).statusCode).toBe(200);
    // Only the revoke that changed something is logged as one.
    const revokedLines = logLines.filter(
      (l) => l.includes('"api key revoked"') && l.includes(made.id),
    );
    expect(revokedLines).toHaveLength(1);
    const after = await h.app.inject({ method: 'GET', url: '/runs', headers: bearer(made.key) });
    expect(after.statusCode).toBe(401);
    const missing = await h.app.inject({
      method: 'POST',
      url: '/api-keys/key_nope/revoke',
      headers: JSON_AUTH,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('REQ-212: a key, even one with every scope, cannot list, create or revoke keys', async () => {
    const made = CreatedApiKey.parse(
      JSON.parse(
        (
          await create({
            name: 'all',
            scopes: [
              'workflows:read',
              'workflows:write',
              'runs:read',
              'runs:write',
              'approvals:read',
              'approvals:decide',
            ],
          })
        ).body,
      ),
    );
    for (const [method, url] of [
      ['GET', '/api-keys'],
      ['POST', '/api-keys'],
      ['POST', `/api-keys/${made.id}/revoke`],
    ] as const) {
      const res = await h.app.inject({
        method,
        url,
        headers: { ...bearer(made.key), 'content-type': 'application/json' },
        payload: method === 'POST' ? JSON.stringify({ name: 'x', scopes: ['runs:read'] }) : '',
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('forbidden');
    }
  });

  it('REQ-212: an unknown scope, no scopes, a blank or long name, an unknown key, an offset or too-near expiry, or a long id is a 400', async () => {
    for (const body of [
      { name: 'x', scopes: ['root'] },
      { name: 'x', scopes: [] },
      { name: ' ', scopes: ['runs:read'] },
      { name: 'x', scopes: ['runs:read'], owner: 'me' },
      { name: 'x', scopes: ['runs:read'], expires_at: '2020-01-01T00:00:00Z' },
      { name: 'x', scopes: ['runs:read'], expires_at: new Date(Date.now() + 30_000).toISOString() },
      { name: 'x', scopes: ['runs:read'], expires_at: '2099-01-01T00:00:00+02:00' },
      { name: 'n'.repeat(101), scopes: ['runs:read'] },
    ]) {
      const res = await create(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
    }
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const ok = await create({ name: 'x', scopes: ['runs:read'], expires_at: future });
    expect(CreatedApiKey.parse(JSON.parse(ok.body)).expires_at).toBe(future);
    const never = await create({ name: 'n'.repeat(100), scopes: ['runs:read'], expires_at: null });
    expect(CreatedApiKey.parse(JSON.parse(never.body)).expires_at).toBeNull();
    // Over the schema's 64 (80) and over the router's 100 (120): both a short 400 (REQ-024).
    for (const n of [80, 120]) {
      const long = await h.app.inject({
        method: 'GET',
        url: `/api-keys/key_${'x'.repeat(n)}`,
        headers: AUTH,
      });
      expect(long.statusCode, String(n)).toBe(400);
      expect(long.body.length).toBeLessThan(400);
    }
  });
});

describe('/api-keys in the OpenAPI document', () => {
  it('REQ-212: the production api documents the four key routes with their 403; graded has none', async () => {
    const prod = await startApi({ env: { RELAY_PROFILE: 'production' } });
    const graded = await startApi();
    try {
      const paths = (h: ApiHarness) =>
        z
          .object({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) })
          .parse(h.app.swagger()).paths;
      const p = paths(prod);
      expect(Object.keys(p['/api-keys'] ?? {}).sort()).toEqual(['get', 'post']);
      expect(Object.keys(p['/api-keys/{keyId}'] ?? {})).toEqual(['get']);
      expect(Object.keys(p['/api-keys/{keyId}/revoke'] ?? {})).toEqual(['post']);
      expect(JSON.stringify(p['/api-keys'])).toContain('"403"');
      expect(Object.keys(paths(graded)).filter((k) => k.startsWith('/api-keys'))).toEqual([]);
    } finally {
      await prod.close();
      await graded.close();
    }
  });
});

describe('/api-keys (graded profile)', () => {
  it('REQ-212: under graded the routes do not exist', async () => {
    const h = await startApi();
    try {
      const res = await h.app.inject({ method: 'GET', url: '/api-keys', headers: AUTH });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
