import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createSamlReplayRepository, type SamlReplayRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login with no workspace set, as a SAML sign-in runs before any tenant.
let db: TestDatabase;
let apiPool: pg.Pool;
let replay: SamlReplayRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  const login = `relay_sr_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  replay = createSamlReplayRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('SAML replay guard (REQ-737)', () => {
  it('REQ-737: an assertion key is accepted once, and expired keys are cleared as new ones come', async () => {
    const later = Date.now() + 300_000;
    expect(await replay.firstUse('idp|_a1', later)).toBe(true);
    expect(await replay.firstUse('idp|_a1', later)).toBe(false);
    expect(await replay.firstUse('other|_a1', later)).toBe(true);
    await db.pool.query(
      `INSERT INTO saml_assertions_seen (key, expires_at) VALUES ('old', now() - interval '1 hour')`,
    );
    expect(await replay.firstUse('idp|_a2', later)).toBe(true);
    const left = await db.pool.query<{ key: string }>(
      `SELECT key FROM saml_assertions_seen ORDER BY key`,
    );
    expect(left.rows.map((r) => r.key)).toEqual(['idp|_a1', 'idp|_a2', 'other|_a1']);
  });

  it('REQ-737: the api role can call the guard but cannot read or write the table', async () => {
    await expect(apiPool.query('SELECT key FROM saml_assertions_seen')).rejects.toThrow(
      'permission denied',
    );
    await expect(
      apiPool.query(`DELETE FROM saml_assertions_seen WHERE key = 'idp|_a1'`),
    ).rejects.toThrow('permission denied');
  });
});
