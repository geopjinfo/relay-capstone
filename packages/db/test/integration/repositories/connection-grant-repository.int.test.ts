import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createConnectionGrantRepository,
  createDb,
  createPool,
  DEFAULT_WORKSPACE_ID,
  type ConnectionGrantRepository,
  type NewGrant,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-466 part two, D-1345: OAuth2 consents. The worker's methods run as the worker's own role, so
// its column grants are what's tested; each method is one statement in autocommit.
let db: TestDatabase;
let workerPool: pg.Pool;
const LOGIN = `relay_worker_login_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
const WS = DEFAULT_WORKSPACE_ID;
let n = 0;

const worker = (): ConnectionGrantRepository =>
  createConnectionGrantRepository(createDb(workerPool));
const admin = (): ConnectionGrantRepository => createConnectionGrantRepository(createDb(db.pool));

/** A fresh consent-based connection with one version, so each test has its own grant row. */
async function connection(): Promise<string> {
  n += 1;
  const name = `OAUTH_${String(n)}`;
  await db.pool.query(
    `WITH c AS (
       INSERT INTO connections (workspace_id, name, type, current_version)
       VALUES ($1, $2, 'oauth2_authorization_code', 1)
     )
     INSERT INTO connection_versions
       (workspace_id, name, version, type, config, allowed_origins, secrets_from, ciphertext)
     VALUES ($1, $2, 1, 'oauth2_authorization_code', '{}', ARRAY['https://api.example:443'], 1, '\\x00')`,
    [WS, name],
  );
  return name;
}

async function row(name: string) {
  const res = await db.pool.query<{
    status: string;
    lease_owner: string | null;
    access: string | null;
    refresh: string | null;
  }>(
    `SELECT status, lease_owner, encode(access_ciphertext, 'escape') AS access,
            encode(refresh_ciphertext, 'escape') AS refresh
     FROM connection_grants WHERE workspace_id = $1 AND name = $2`,
    [WS, name],
  );
  return res.rows[0];
}

const consent = (name: string, over: Partial<NewGrant> = {}): NewGrant => ({
  name,
  clientId: 'relay',
  tokenUrl: 'https://auth.example/token',
  version: 1,
  grantedBy: null,
  access: Buffer.from('access-1'),
  expiresInSeconds: 3_600,
  refresh: Buffer.from('refresh-1'),
  ...over,
});

/** A granted connection whose access token is due, so a worker may refresh it. */
async function due(name: string): Promise<void> {
  await admin().grant(WS, consent(name));
  await db.pool.query(
    `UPDATE connection_grants SET refresh_at = now() - interval '1 second' WHERE name = $1`,
    [name],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key)
     VALUES ($1, '0123456789abcdef', '\\x00') ON CONFLICT DO NOTHING`,
    [WS],
  );
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`);
  // The worker names the run's workspace on every transaction (REQ-714); this login stands for it.
  await db.pool.query(`ALTER ROLE ${LOGIN} SET relay.workspace_id = '${WS}'`);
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

describe('connection grants (REQ-466 part two)', () => {
  it('REQ-466: a consent is stored, shown without its tokens, and replaced by the next one', async () => {
    const name = await connection();
    expect(await admin().consent(WS, name)).toEqual({ status: 'none' });
    await admin().grant(WS, consent(name));
    expect(await admin().consent(WS, name)).toMatchObject({ status: 'granted' });
    expect(await worker().read(WS, name)).toEqual({
      status: 'granted',
      clientId: 'relay',
      tokenUrl: 'https://auth.example/token',
      freshAccess: Buffer.from('access-1'),
      refresh: Buffer.from('refresh-1'),
      leaseHeld: false,
    });
    await admin().grant(WS, consent(name, { access: Buffer.from('access-2'), clientId: 'other' }));
    expect(await row(name)).toMatchObject({ access: 'access-2', status: 'granted' });
    expect((await worker().read(WS, name))?.clientId).toBe('other');
  });

  it('REQ-466 part three: a consent token the target refused is made due only while it is still the stored one and the grant is live', async () => {
    const name = await connection();
    await admin().grant(WS, consent(name));
    expect(await worker().expire(WS, name, Buffer.from('access-old'))).toBe(false);
    expect((await worker().read(WS, name))?.freshAccess).toEqual(Buffer.from('access-1'));
    expect(await worker().expire(WS, name, Buffer.from('access-1'))).toBe(true);
    expect((await worker().read(WS, name))?.freshAccess).toBeNull();
    expect(await worker().claim(WS, name, 'w1')).toEqual({ refresh: Buffer.from('refresh-1') });
  });

  it('REQ-466 part three: a refusal changes nothing on a revoked grant or one already due and leased', async () => {
    const revoked = await connection();
    await admin().grant(WS, consent(revoked));
    await admin().disconnect(WS, revoked);
    expect(await worker().expire(WS, revoked, Buffer.from('access-1'))).toBe(false);
    const leased = await connection();
    await admin().grant(WS, consent(leased));
    await due(leased);
    expect(await worker().claim(WS, leased, 'w1')).not.toBeNull();
    expect(await worker().expire(WS, leased, Buffer.from('access-1'))).toBe(false);
    expect((await row(leased))?.lease_owner).toBe('w1');
  });

  it('REQ-466 part three: a grant with no refresh token is never made due by a refusal, so a 401 can not end the consent', async () => {
    const name = await connection();
    await admin().grant(WS, consent(name, { refresh: null }));
    expect(await worker().expire(WS, name, Buffer.from('access-1'))).toBe(false);
    expect((await worker().read(WS, name))?.freshAccess).toEqual(Buffer.from('access-1'));
  });

  it('REQ-466: of many workers refreshing a due grant at once, exactly one gets the lease', async () => {
    const name = await connection();
    await due(name);
    expect((await worker().read(WS, name))?.freshAccess).toBeNull();
    const owners = Array.from({ length: 8 }, (_, i) => `w${String(i)}`);
    const won = await Promise.all(owners.map((o) => worker().claim(WS, name, o)));
    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await row(name))?.lease_owner).toBe(owners[won.findIndex((w) => w !== null)]);
    expect((await worker().read(WS, name))?.leaseHeld).toBe(true);
  });

  it('REQ-466: nobody claims a grant whose access token is still fresh', async () => {
    const name = await connection();
    await admin().grant(WS, consent(name));
    expect(await worker().claim(WS, name, 'w1')).toBeNull();
  });

  it('REQ-466: the holder stores a refreshed token and a rotated refresh token, which the next claim hands back; without one the old refresh token stays', async () => {
    const name = await connection();
    await due(name);
    expect(await worker().claim(WS, name, 'w1')).not.toBeNull();
    expect(await worker().store(WS, name, 'w1', Buffer.from('access-2'), 3_600, null)).toBe(true);
    expect(await row(name)).toMatchObject({
      access: 'access-2',
      refresh: 'refresh-1',
      lease_owner: null,
    });
    await db.pool.query(
      `UPDATE connection_grants SET refresh_at = now() - interval '1 second' WHERE name = $1`,
      [name],
    );
    // The claim hands back the refresh token as stored now, not an earlier read's.
    expect(await worker().claim(WS, name, 'w2')).toEqual({ refresh: Buffer.from('refresh-1') });
    expect(
      await worker().store(
        WS,
        name,
        'w2',
        Buffer.from('access-3'),
        3_600,
        Buffer.from('refresh-2'),
      ),
    ).toBe(true);
    expect(await row(name)).toMatchObject({ access: 'access-3', refresh: 'refresh-2' });
    await db.pool.query(
      `UPDATE connection_grants SET refresh_at = now() - interval '1 second' WHERE name = $1`,
      [name],
    );
    expect(await worker().claim(WS, name, 'w3')).toEqual({ refresh: Buffer.from('refresh-2') });
  });

  it('REQ-466: a new consent clears the lease, so a refresh that raced it stores nothing', async () => {
    const name = await connection();
    await due(name);
    expect(await worker().claim(WS, name, 'slow')).not.toBeNull();
    await admin().grant(WS, consent(name, { access: Buffer.from('fresh-consent') }));
    expect(await worker().store(WS, name, 'slow', Buffer.from('stale'), 3_600, null)).toBe(false);
    expect(await worker().revoke(WS, name, 'slow', 'invalid_grant')).toBe(false);
    expect(await row(name)).toMatchObject({ access: 'fresh-consent', status: 'granted' });
  });

  it('REQ-466: the holder revokes a refused grant, dropping its tokens, and nobody can claim it after', async () => {
    const name = await connection();
    await due(name);
    expect(await worker().claim(WS, name, 'w1')).not.toBeNull();
    expect(await worker().revoke(WS, name, 'w2', 'invalid_grant')).toBe(false);
    expect(await worker().revoke(WS, name, 'w1', 'invalid_grant')).toBe(true);
    expect(await row(name)).toMatchObject({ status: 'revoked', access: null, refresh: null });
    expect(await admin().consent(WS, name)).toMatchObject({
      status: 'revoked',
      reason: 'invalid_grant',
    });
    expect(await worker().claim(WS, name, 'w3')).toBeNull();
  });

  it('REQ-466: disconnect drops the tokens once; release gives the lease back only for its holder', async () => {
    const name = await connection();
    await due(name);
    expect(await worker().claim(WS, name, 'w1')).not.toBeNull();
    await worker().release(WS, name, 'w2');
    expect((await row(name))?.lease_owner).toBe('w1');
    await worker().release(WS, name, 'w1');
    expect((await row(name))?.lease_owner).toBeNull();
    expect(await admin().disconnect(WS, name)).toBe(true);
    expect(await admin().disconnect(WS, name)).toBe(false);
    expect(await row(name)).toMatchObject({ status: 'revoked', access: null, refresh: null });
    expect(await admin().consent(WS, name)).toMatchObject({ reason: 'disconnected' });
  });

  it('REQ-466: the worker role can neither insert a grant nor change who it was issued to', async () => {
    const name = await connection();
    await expect(worker().grant(WS, consent(name))).rejects.toThrow(/permission denied/);
    await admin().grant(WS, consent(name));
    await expect(
      workerPool.query(`UPDATE connection_grants SET client_id = 'x' WHERE name = $1`, [name]),
    ).rejects.toThrow(/permission denied/);
  });
});
