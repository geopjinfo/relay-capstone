import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

let seq = 0;
async function insertKey(tenant: string | null): Promise<string> {
  seq += 1;
  const id = `key_frozen_${String(seq)}`;
  await db.pool.query(
    `INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes, tenant)
     VALUES ($1, 'ws_default', 'k', $2, $3, ARRAY['runs:write'], $4)`,
    [id, `rly_test_frozen${String(seq).padStart(2, '0')}`, Buffer.alloc(32, seq), tenant],
  );
  return id;
}

/** Runs `sql` as relay_api in ws_default, in a transaction that is always rolled back. */
async function asApi(sql: string, params: unknown[]): Promise<pg.QueryResult> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_api');
    await client.query(`SELECT set_config('relay.workspace_id', 'ws_default', true)`);
    return await client.query(sql, params);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('api_keys.tenant is fixed at insert', () => {
  it('REQ-384: relay_api can still revoke and rename a tenant key, but not change its tenant', async () => {
    const id = await insertKey('acme');
    await expect(
      asApi(`UPDATE api_keys SET revoked_at = now(), name = 'renamed' WHERE id = $1`, [id]),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      asApi(`UPDATE api_keys SET tenant = 'globex' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApi(`UPDATE api_keys SET tenant = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-384: an untenanted key can’t gain a tenant, and the owner is held to it too', async () => {
    const id = await insertKey(null);
    await expect(
      asApi(`UPDATE api_keys SET tenant = 'acme' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`UPDATE api_keys SET tenant = 'acme' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    // Setting it to what it already is changes nothing, so a whole-row write still works.
    await expect(
      db.pool.query(`UPDATE api_keys SET tenant = NULL, last_used_at = now() WHERE id = $1`, [id]),
    ).resolves.toMatchObject({ rowCount: 1 });
  });
});
