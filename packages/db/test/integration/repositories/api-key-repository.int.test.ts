import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApiKeyRepository,
  createDb,
  createPool,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  type ApiKeyRepository,
  type NewApiKey,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let keys: ApiKeyRepository;
let other: ApiKeyRepository;
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', $1, 'Other')`,
    [DEFAULT_ORG_ID],
  );
  keys = createApiKeyRepository(createDb(pool), DEFAULT_SCOPE);
  other = createApiKeyRepository(createDb(pool), { workspaceId: 'ws_other' });
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function newKey(overrides: Partial<NewApiKey> = {}): NewApiKey & { secret: string } {
  const secret = `rly_test_${randomBytes(18).toString('hex')}`;
  return {
    id: `key_${String(++seq).padStart(8, '0')}`,
    name: 'ci',
    prefix: secret.slice(0, 17),
    secretSha256: createHash('sha256').update(secret).digest(),
    scopes: ['runs:read'],
    createdByUserId: null,
    expiresAt: null,
    secret,
    ...overrides,
  };
}

const sha = (secret: string): Buffer => createHash('sha256').update(secret).digest();

describe('api key repository', () => {
  it('REQ-212: stores the hash and prefix, never the secret, in the scope workspace', async () => {
    const k = newKey({ scopes: ['runs:read', 'runs:write', 'runs:read'] });
    const made = await keys.create(k);
    expect(made).toMatchObject({
      id: k.id,
      workspaceId: 'ws_default',
      prefix: k.prefix,
      scopes: ['runs:read', 'runs:write'],
      revokedAt: null,
      lastUsedAt: null,
    });
    const row = await db.pool.query<Record<string, unknown>>(
      'SELECT * FROM api_keys WHERE id = $1',
      [k.id],
    );
    expect(JSON.stringify(row.rows[0])).not.toContain(k.secret);
    expect((await keys.findUsable(sha(k.secret)))?.id).toBe(k.id);
  });

  it('REQ-212: a revoked or expired key is not usable, and revoking twice says so', async () => {
    const revoked = newKey();
    await keys.create(revoked);
    expect(await keys.revoke(revoked.id)).toBe('revoked');
    expect(await keys.revoke(revoked.id)).toBe('already_revoked');
    expect(await keys.findUsable(sha(revoked.secret))).toBeNull();
    expect((await keys.get(revoked.id))?.revokedAt).toBeInstanceOf(Date);

    const expiring = newKey({ expiresAt: new Date(Date.now() + 60_000) });
    await keys.create(expiring);
    expect((await keys.findUsable(sha(expiring.secret)))?.id).toBe(expiring.id);
    await db.pool.query(
      `UPDATE api_keys SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE id = $1`,
      [expiring.id],
    );
    expect(await keys.findUsable(sha(expiring.secret))).toBeNull();
    expect(await keys.findUsable(sha('rly_test_unknown'))).toBeNull();
  });

  it("REQ-212: a workspace can't list, read or revoke another workspace's keys", async () => {
    const k = newKey();
    await other.create(k);
    expect((await keys.list()).map((x) => x.id)).not.toContain(k.id);
    expect(await keys.get(k.id)).toBeNull();
    expect(await keys.revoke(k.id)).toBe('not_found');
    expect((await other.list()).map((x) => x.id)).toEqual([k.id]);
    // The key itself says which workspace its caller acts in.
    expect((await keys.findUsable(sha(k.secret)))?.workspaceId).toBe('ws_other');
  });

  it('REQ-212: last_used_at is written at most once per debounce window', async () => {
    const k = newKey();
    await keys.create(k);
    expect(await keys.touch(k.id, 60)).toBe(true);
    expect(await keys.touch(k.id, 60)).toBe(false);
    await db.pool.query(
      `UPDATE api_keys SET last_used_at = now() - interval '61 seconds' WHERE id = $1`,
      [k.id],
    );
    expect(await keys.touch(k.id, 60)).toBe(true);
  });

  it('REQ-212: the table refuses an unknown scope, an empty scope list, a short hash, a reused secret and a whole key as prefix', async () => {
    const k = newKey();
    await keys.create(k);
    const insert = (scopes: string[], hash: Buffer, id: string, prefix = 'rly_test_abcd1234') =>
      db.pool.query(
        `INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes)
         VALUES ($1, 'ws_default', 'x', $4, $2, $3)`,
        [id, hash, scopes, prefix],
      );
    await expect(insert(['root'], sha('a'), 'key_bad1')).rejects.toMatchObject({
      constraint: 'api_keys_scopes_check',
    });
    await expect(insert([], sha('b'), 'key_bad2')).rejects.toMatchObject({
      constraint: 'api_keys_scopes_check',
    });
    await expect(insert(['runs:read'], Buffer.alloc(16), 'key_bad3')).rejects.toMatchObject({
      constraint: 'api_keys_secret_sha256_check',
    });
    await expect(insert(['runs:read'], k.secretSha256, 'key_bad4')).rejects.toMatchObject({
      constraint: 'api_keys_secret_key',
    });
    // A whole key in the prefix column would be the secret in clear.
    await expect(
      insert(['runs:read'], sha('c'), 'key_bad5', `rly_test_${'a'.repeat(36)}`),
    ).rejects.toMatchObject({ constraint: 'api_keys_prefix_check' });
  });
});
