import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAiRunKeyRepository,
  createDb,
  createPool,
  createUnitOfWork,
  type AiRunKeyRepository,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-416 part two, D-1529: a workspace's run key, run as the api's own role so its grants and
// the workspace policy are what's tested.
let db: TestDatabase;
let apiPool: pg.Pool;
const LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
let n = 0;

function inWorkspace(ws: string): UnitOfWork<{ readonly runKeys: AiRunKeyRepository }> {
  return createUnitOfWork(
    createDb(apiPool),
    (ex) => ({ runKeys: createAiRunKeyRepository(ex, { workspaceId: ws }) }),
    { workspaceId: ws },
  );
}

function tx<T>(ws: string, fn: (r: AiRunKeyRepository) => Promise<T>): Promise<T> {
  return inWorkspace(ws)
    .transaction(async ({ runKeys }) => ({ ok: true as const, value: await fn(runKeys) }))
    .then((res) => res.value);
}

/** A workspace of its own for each test, so rows don't carry over. */
function workspace(): Promise<string> {
  n += 1;
  return Promise.resolve(`ws_rk_${String(n)}`);
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('ai run key repository (REQ-416 part two)', () => {
  it('REQ-416: one mint holds the lease, stores generation 1 and frees the lease; the next stores 2', async () => {
    const ws = await workspace();
    expect(await tx(ws, (r) => r.read())).toBeNull();
    expect(await tx(ws, (r) => r.claim('m1', 30))).toBe(true);
    expect(await tx(ws, (r) => r.claim('m2', 30))).toBe(false);
    expect(await tx(ws, (r) => r.read())).toBeNull();

    const first = await tx(ws, async (r) => {
      const g = await r.nextGeneration('m1');
      expect(g).toBe(1);
      return r.store('m1', `run:${ws}`, Buffer.from('sealed-1'), g ?? 0);
    });
    expect(first).toMatchObject({ keyId: `run:${ws}`, generation: 1 });

    expect(await tx(ws, (r) => r.claim('m2', 30))).toBe(true);
    await tx(ws, async (r) => {
      const g = await r.nextGeneration('m2');
      expect(g).toBe(2);
      return r.store('m2', `run:${ws}`, Buffer.from('sealed-2'), g ?? 0);
    });
    const sealed = await tx(ws, (r) => r.readSealed());
    expect(sealed?.generation).toBe(2);
    expect(sealed?.ciphertext.toString()).toBe('sealed-2');
  });

  it('REQ-416: a mint whose lease ran out or was released stores nothing, and a lapsed lease can be taken', async () => {
    const ws = await workspace();
    expect(await tx(ws, (r) => r.claim('slow', 30))).toBe(true);
    await db.pool.query(
      `UPDATE ai_run_keys SET lease_expires_at = now() - interval '1 second' WHERE workspace_id = $1`,
      [ws],
    );
    expect(await tx(ws, (r) => r.nextGeneration('slow'))).toBeNull();
    expect(await tx(ws, (r) => r.claim('fast', 30))).toBe(true);
    expect(await tx(ws, (r) => r.store('slow', `run:${ws}`, Buffer.from('x'), 1))).toBeNull();
    await tx(ws, (r) => r.release('slow'));
    expect(await tx(ws, (r) => r.nextGeneration('fast'))).toBe(1);
    await tx(ws, (r) => r.release('fast'));
    expect(await tx(ws, (r) => r.nextGeneration('fast'))).toBeNull();
    expect(await tx(ws, (r) => r.claim('again', 30))).toBe(true);
  });

  it("REQ-416: the api sees and writes only its own workspace's run key", async () => {
    const a = await workspace();
    const b = await workspace();
    await tx(a, async (r) => {
      await r.claim('m', 30);
      await r.store('m', `run:${a}`, Buffer.from('a'), (await r.nextGeneration('m')) ?? 0);
    });
    expect(await tx(b, (r) => r.read())).toBeNull();
    const client = await apiPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [b]);
      const seen = await client.query('SELECT workspace_id FROM ai_run_keys');
      expect(seen.rows).toEqual([]);
      await expect(
        client.query(
          `INSERT INTO ai_run_keys (workspace_id, lease_owner, lease_expires_at) VALUES ($1, 'x', now())`,
          [a],
        ),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-416: the table refuses a key id for another workspace, a half-stored key and deletes by the api', async () => {
    const ws = await workspace();
    await expect(
      db.pool.query(
        `INSERT INTO ai_run_keys (workspace_id, key_id, ciphertext, generation, minted_at)
         VALUES ($1, 'run:elsewhere', '\\x00', 1, now())`,
        [ws],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.pool.query(
        `INSERT INTO ai_run_keys (workspace_id, key_id, generation) VALUES ($1, $2, 1)`,
        [ws, `run:${ws}`],
      ),
    ).rejects.toThrow(/check constraint/);
    const client = await apiPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [ws]);
      await expect(client.query('DELETE FROM ai_run_keys')).rejects.toThrow(/permission denied/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  it('REQ-416: two claims racing on a new workspace leave exactly one holder', async () => {
    const ws = await workspace();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => tx(ws, (r) => r.claim(`racer-${String(i)}`, 30))),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('REQ-416: a claim queued behind a store in flight waits for it, then takes the cleared lease', async () => {
    const ws = await workspace();
    expect(await tx(ws, (r) => r.claim('first', 30))).toBe(true);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const storing = tx(ws, async (r) => {
      const g = await r.nextGeneration('first');
      locked();
      await held;
      return r.store('first', `run:${ws}`, Buffer.from('k1'), g ?? 0);
    });
    await isLocked;
    const claiming = tx(ws, (r) => r.claim('second', 30));
    // The second claim's upsert blocks on the row the store locked.
    await expect
      .poll(
        async () =>
          (
            await db.pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE 'insert into "ai_run_keys"%'`,
            )
          ).rows[0]?.n,
        { timeout: 5_000 },
      )
      .toBe(1);
    release();
    expect(await storing).toMatchObject({ generation: 1 });
    expect(await claiming).toBe(true);
    expect(await tx(ws, (r) => r.nextGeneration('second'))).toBe(2);
  });

  it('REQ-416: a claim queued behind a store that keeps a live lease loses', async () => {
    const ws = await workspace();
    expect(await tx(ws, (r) => r.claim('holder', 30))).toBe(true);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Holds the row lock without storing, so the lease stays live when it commits.
    const holding = tx(ws, async (r) => {
      await r.nextGeneration('holder');
      locked();
      await held;
    });
    await isLocked;
    const claiming = tx(ws, (r) => r.claim('late', 30));
    await expect
      .poll(
        async () =>
          (
            await db.pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE 'insert into "ai_run_keys"%'`,
            )
          ).rows[0]?.n,
        { timeout: 5_000 },
      )
      .toBe(1);
    release();
    await holding;
    expect(await claiming).toBe(false);
  });
  it('REQ-416: a store whose own lease ran out stores nothing, even with no one else holding it', async () => {
    const ws = await workspace();
    expect(await tx(ws, (r) => r.claim('late', 30))).toBe(true);
    await db.pool.query(
      `UPDATE ai_run_keys SET lease_expires_at = now() - interval '1 second' WHERE workspace_id = $1`,
      [ws],
    );
    expect(await tx(ws, (r) => r.store('late', `run:${ws}`, Buffer.from('x'), 1))).toBeNull();
    expect(await tx(ws, (r) => r.read())).toBeNull();
  });
});
