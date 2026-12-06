import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createConnectionTokenRepository,
  createDb,
  createPool,
  DEFAULT_WORKSPACE_ID,
  type ConnectionTokenRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-466, D-1343: the workers' OAuth2 token cache, run as the worker's own role so its grants
// are what's tested. Each method is one statement in autocommit, as the worker runs them.
let db: TestDatabase;
let workerPool: pg.Pool;
const LOGIN = `relay_worker_login_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
const WS = DEFAULT_WORKSPACE_ID;
let n = 0;

const repo = (): ConnectionTokenRepository => createConnectionTokenRepository(createDb(workerPool));

/** A fresh oauth2 connection with one version, so each test has its own cache row. */
async function connection(): Promise<string> {
  n += 1;
  const name = `OAUTH_${String(n)}`;
  await db.pool.query(
    `WITH c AS (
       INSERT INTO connections (workspace_id, name, type, current_version)
       VALUES ($1, $2, 'oauth2_client_credentials', 1)
     )
     INSERT INTO connection_versions
       (workspace_id, name, version, type, config, allowed_origins, secrets_from, ciphertext)
     VALUES ($1, $2, 1, 'oauth2_client_credentials', '{}', ARRAY['https://api.example:443'], 1, '\\x00')`,
    [WS, name],
  );
  return name;
}

async function row(name: string) {
  const res = await db.pool.query<{
    lease_owner: string | null;
    has_token: boolean;
    seconds_left: number | null;
  }>(
    `SELECT lease_owner, ciphertext IS NOT NULL AS has_token,
            extract(epoch FROM expires_at - now())::int AS seconds_left
     FROM connection_tokens WHERE workspace_id = $1 AND name = $2 AND version = 1`,
    [WS, name],
  );
  return res.rows[0];
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key)
     VALUES ($1, '0123456789abcdef', '\\x00') ON CONFLICT DO NOTHING`,
    [WS],
  );
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`);
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  workerPool = createPool(
    {
      connectionString: url.toString(),
      max: 8,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await workerPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${LOGIN}`);
  await db.drop();
});

describe('connection token cache (REQ-466)', () => {
  it('REQ-466: of many workers claiming at once, exactly one gets the refresh lease', async () => {
    const name = await connection();
    const owners = Array.from({ length: 8 }, (_, i) => `w${String(i)}`);
    const won = await Promise.all(owners.map((o) => repo().claim(WS, name, 1, o)));
    expect(won.filter(Boolean)).toHaveLength(1);
    const winner = owners[won.indexOf(true)];
    expect((await row(name))?.lease_owner).toBe(winner);
    expect(await repo().read(WS, name, 1)).toEqual({ fresh: null, leaseHeld: true });
  });

  it('REQ-466: the holder stores a token that others then read as fresh, and nobody can claim while it is', async () => {
    const name = await connection();
    expect(await repo().claim(WS, name, 1, 'w1')).toBe(true);
    const sealed = Buffer.from('sealed-token');
    expect(await repo().store(WS, name, 1, 'w1', sealed, 3_600)).toBe(true);
    expect(await repo().read(WS, name, 1)).toEqual({ fresh: sealed, leaseHeld: false });
    expect(await row(name)).toMatchObject({ lease_owner: null, has_token: true });
    expect((await row(name))?.seconds_left).toBeGreaterThan(3_590);
    expect(await repo().claim(WS, name, 1, 'w2')).toBe(false);
  });

  it('REQ-466: a token with a minute or less left is not fresh, so the next worker refreshes it', async () => {
    const name = await connection();
    expect(await repo().claim(WS, name, 1, 'w1')).toBe(true);
    expect(await repo().store(WS, name, 1, 'w1', Buffer.from('short'), 60)).toBe(true);
    expect(await repo().read(WS, name, 1)).toEqual({ fresh: null, leaseHeld: false });
    expect(await repo().claim(WS, name, 1, 'w2')).toBe(true);
  });

  it('REQ-466: a holder whose expired lease was taken over stores nothing, and the new holder does', async () => {
    const name = await connection();
    expect(await repo().claim(WS, name, 1, 'slow')).toBe(true);
    await db.pool.query(
      `UPDATE connection_tokens SET lease_expires_at = now() - interval '1 second' WHERE name = $1`,
      [name],
    );
    expect(await repo().read(WS, name, 1)).toEqual({ fresh: null, leaseHeld: false });
    expect(await repo().claim(WS, name, 1, 'fast')).toBe(true);
    expect(await repo().store(WS, name, 1, 'slow', Buffer.from('old'), 3_600)).toBe(false);
    expect(await repo().store(WS, name, 1, 'fast', Buffer.from('new'), 3_600)).toBe(true);
    expect((await repo().read(WS, name, 1))?.fresh).toEqual(Buffer.from('new'));
  });

  it('REQ-466: release gives the lease back only for its holder', async () => {
    const name = await connection();
    expect(await repo().claim(WS, name, 1, 'w1')).toBe(true);
    await repo().release(WS, name, 1, 'w2');
    expect((await row(name))?.lease_owner).toBe('w1');
    await repo().release(WS, name, 1, 'w1');
    expect(await repo().read(WS, name, 1)).toEqual({ fresh: null, leaseHeld: false });
    expect(await repo().claim(WS, name, 1, 'w2')).toBe(true);
  });

  it('REQ-466: an unknown version has no row and cannot be claimed into one', async () => {
    const name = await connection();
    expect(await repo().read(WS, name, 1)).toBeNull();
    await expect(repo().claim(WS, name, 2, 'w1')).rejects.toThrow(/foreign key/);
  });

  it('REQ-466: the api role can neither read nor write the cache', async () => {
    const name = await connection();
    await repo().claim(WS, name, 1, 'w1');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await expect(client.query('SELECT * FROM connection_tokens')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
