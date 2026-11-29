import { sql } from 'kysely';
import { ErrorBody } from '@relay/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiKeyRepository, DEFAULT_SCOPE, type ApiKeyRepository } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const V1_401 = JSON.stringify({
  error: { code: 'unauthorized', message: 'Missing or invalid bearer token' },
});

let seq = 0;
async function newKey(
  repo: ApiKeyRepository,
  scopes: string[],
): Promise<{ id: string; key: string }> {
  const minted = mintApiKey('test');
  const id = `key_int${String(++seq).padStart(5, '0')}`;
  await repo.create({
    id,
    name: 'int',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes,
    createdByUserId: null,
    expiresAt: null,
  });
  return { id, key: minted.key };
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe('API key auth against Postgres (production profile)', () => {
  let h: ApiHarness;
  let repo: ApiKeyRepository;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    await h.seed();
    repo = createApiKeyRepository(h.db, DEFAULT_SCOPE);
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-212: a stored key reads runs, is stamped once, and is refused with the v1 401 once revoked', async () => {
    const { id, key } = await newKey(repo, ['runs:read']);
    const first = await h.app.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(first.statusCode).toBe(200);
    await expect.poll(async () => (await repo.get(id))?.lastUsedAt).toBeInstanceOf(Date);
    const stamped = (await repo.get(id))?.lastUsedAt;
    await h.app.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect((await repo.get(id))?.lastUsedAt).toEqual(stamped);

    expect(await repo.revoke(id)).toBe('revoked');
    const after = await h.app.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(after.statusCode).toBe(401);
    expect(after.body).toBe(V1_401);
  });

  it('REQ-212: scopes split triggering from deciding, and the demo token still works', async () => {
    const { key } = await newKey(repo, ['runs:write', 'approvals:read']);
    const trigger = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_slow_fulfillment/trigger',
      headers: { ...bearer(key), 'content-type': 'application/json' },
      payload: JSON.stringify({ input: { order_id: 'ord_key' } }),
    });
    expect(trigger.statusCode).toBe(202);
    const list = await h.app.inject({ method: 'GET', url: '/approvals', headers: bearer(key) });
    expect(list.statusCode).toBe(200);
    const decide = await h.app.inject({
      method: 'POST',
      url: '/approvals/apr_none/approve',
      headers: { ...bearer(key), 'content-type': 'application/json' },
    });
    expect(decide.statusCode).toBe(403);
    expect(ErrorBody.parse(JSON.parse(decide.body)).error.code).toBe('forbidden');
    const demo = await h.app.inject({ method: 'GET', url: '/runs', headers: AUTH });
    expect(demo.statusCode).toBe(200);
  });

  it('REQ-212: an expired key gets the v1 401', async () => {
    const { id, key } = await newKey(repo, ['runs:read']);
    await sql`UPDATE api_keys SET created_at = now() - interval '1 minute',
      expires_at = now() - interval '1 second' WHERE id = ${id}`.execute(h.db);
    const res = await h.app.inject({ method: 'GET', url: '/runs', headers: bearer(key) });
    expect(res.body).toBe(V1_401);
  });
});
