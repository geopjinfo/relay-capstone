import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, createPurgeRepository } from '@relay/db';
import { createMeterRepository } from '../../src/repositories/meter-repository.js';
import { createPrismDb, usage, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;

beforeAll(async () => {
  db = await createPrismDb();
}, 60_000);

afterAll(async () => {
  await db.drop();
});

it('REQ-596: skips locked and held reservations, keeps ledger totals, and applies both retention windows', async () => {
  const meter = createMeterRepository(db.wide);
  const key = await db.seedKey('retention-key');
  const held = randomUUID();
  const settled = randomUUID();
  const fresh = randomUUID();
  const released = randomUUID();
  const expired = randomUUID();
  const ids = [held, settled, fresh, released, expired];
  for (const reservationId of ids) {
    expect(
      (await meter.admit({ key, reservationId, holdMicros: 50n, holdForMs: 60_000 })).kind,
    ).toBe('admitted');
  }
  expect(await meter.settle(settled, 20n)).toBe(true);
  expect(await meter.settle(fresh, 10n)).toBe(true);
  await db.pool.query(
    "UPDATE prism.reservations SET expires_at = now() - interval '1 second' WHERE id = ANY($1)",
    [[released, expired]],
  );
  expect(await meter.sweep(10)).toBe(2);
  await db.pool.query("UPDATE prism.reservations SET status = 'released' WHERE id = $1", [
    released,
  ]);
  await db.pool.query(
    `UPDATE prism.reservations SET created_at = now() - interval '3 days',
       expires_at = now() - interval '2 days',
       settled_at = CASE WHEN status = 'held' OR id = $1 THEN settled_at ELSE now() - interval '2 days' END`,
    [fresh],
  );
  await db.pool.query(`
    INSERT INTO prism.requests (id, status, latency_ms, created_at)
    VALUES ('old', 401, 0, now() - interval '31 days'), ('recent', 200, 0, now() - interval '29 days')
  `);
  await db.pool.query(
    `
    INSERT INTO prism.rate (key_id, minute, count)
    VALUES ($1, date_trunc('minute', now() - interval '25 hours'), 7),
           ($1, date_trunc('minute', now() - interval '23 hours'), 4)
  `,
    [key.id],
  );

  const url = new URL(db.url);
  url.searchParams.set('options', '-c role=relay_purge');
  const purgePool = new pg.Pool({ connectionString: url.toString() });
  // DROP DATABASE WITH (FORCE) at teardown ends idle clients with 57P01; don't let it surface.
  purgePool.on('error', () => undefined);
  const purgeDb = createDb(purgePool);
  const purge = createPurgeRepository(purgeDb);
  const lock = await db.pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM prism.reservations WHERE id = $1 FOR UPDATE', [settled]);

    expect(await purge.purgePrismBatch(null, 1)).toBe(true);
    const reservations = () => db.pool.query<{ id: string }>('SELECT id FROM prism.reservations');
    expect((await reservations()).rows).toHaveLength(4);
    expect(await purge.purgePrismBatch(null, 5)).toBe(false);
    expect((await reservations()).rows.map((row) => row.id).sort()).toEqual(
      [held, settled, fresh].sort(),
    );
    expect((await db.pool.query('SELECT id FROM prism.requests')).rowCount).toBe(2);

    await lock.query('ROLLBACK');
    expect(await purge.purgePrismBatch(30, 5)).toBe(false);
    expect((await reservations()).rows.map((row) => row.id).sort()).toEqual([held, fresh].sort());
    expect((await db.pool.query('SELECT id FROM prism.requests')).rows).toEqual([{ id: 'recent' }]);
    const rates = await db.pool.query<{ count: number }>('SELECT count FROM prism.rate');
    expect(rates.rows.map((r) => r.count)).toContain(4);
    expect(rates.rows.map((r) => r.count)).not.toContain(7);
    const currentRates = await db.pool.query<{ count: number }>(
      "SELECT sum(count)::integer AS count FROM prism.rate WHERE minute > now() - interval '1 hour'",
    );
    expect(currentRates.rows).toEqual([{ count: ids.length }]);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 30n, reserved: 50n });
    expect(await meter.settle(held, 15n)).toBe(true);
    expect(await usage(db.pool, key.id)).toEqual({ spent: 45n, reserved: 0n });
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
    await purgeDb.destroy();
  }
}, 15_000);

it('REQ-596: default workspace retention purges old default and legacy requests only', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      INSERT INTO prism.requests (id, workspace_id, status, latency_ms, created_at)
      VALUES ('old-legacy', NULL, 200, 0, now() - interval '31 days'),
             ('old-default', 'ws_default', 200, 0, now() - interval '31 days'),
             ('old-other', 'ws_other', 200, 0, now() - interval '31 days')
    `);
    await client.query('SET LOCAL ROLE relay_purge');
    await client.query('SELECT prism.purge_retention_batch(30, 100)');
    await client.query('RESET ROLE');
    const remaining = await client.query("SELECT id FROM prism.requests WHERE id LIKE 'old-%'");
    expect(remaining.rows).toEqual([{ id: 'old-other' }]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

it("REQ-596: a non-default workspace's retention purges its own old requests and no one else's", async () => {
  await db.pool.query(`
    INSERT INTO prism.requests (id, workspace_id, status, latency_ms, created_at)
    VALUES ('ws-legacy', NULL, 200, 0, now() - interval '31 days'),
           ('ws-default', 'ws_default', 200, 0, now() - interval '31 days'),
           ('ws-other-old', 'ws_other', 200, 0, now() - interval '31 days'),
           ('ws-other-new', 'ws_other', 200, 0, now() - interval '29 days'),
           ('ws-third-old', 'ws_third', 200, 0, now() - interval '31 days')
  `);
  const url = new URL(db.url);
  url.searchParams.set('options', '-c role=relay_purge');
  const purgePool = new pg.Pool({ connectionString: url.toString() });
  purgePool.on('error', () => undefined);
  const purgeDb = createDb(purgePool);
  const remaining = async () =>
    (
      await db.pool.query<{ id: string }>(
        "SELECT id FROM prism.requests WHERE id LIKE 'ws-%' ORDER BY id",
      )
    ).rows.map((r) => r.id);
  try {
    const other = createPurgeRepository(purgeDb, { workspaceId: 'ws_other' });
    expect(await other.purgePrismBatch(30, 100)).toBe(false);
    expect(await remaining()).toEqual(['ws-default', 'ws-legacy', 'ws-other-new', 'ws-third-old']);
    // The default workspace still owns the rows written before requests named a workspace.
    expect(await createPurgeRepository(purgeDb).purgePrismBatch(30, 100)).toBe(false);
    expect(await remaining()).toEqual(['ws-other-new', 'ws-third-old']);
  } finally {
    await db.pool.query("DELETE FROM prism.requests WHERE id LIKE 'ws-%'");
    await purgeDb.destroy();
  }
});

it('REQ-596: a 0029 routine relay_purge cannot execute reads as not installed, so the default workspace still purges', async () => {
  const ungranted = await createPrismDb();
  const url = new URL(ungranted.url);
  url.searchParams.set('options', '-c role=relay_purge');
  const purgePool = new pg.Pool({ connectionString: url.toString() });
  purgePool.on('error', () => undefined);
  const purgeDb = createDb(purgePool);
  try {
    await ungranted.pool.query(`
      REVOKE EXECUTE ON FUNCTION prism.purge_retention_batch(text, integer, integer) FROM relay_purge;
      INSERT INTO prism.requests (id, workspace_id, status, latency_ms, created_at)
      VALUES ('old-default', 'ws_default', 200, 0, now() - interval '31 days'),
             ('old-other', 'ws_other', 200, 0, now() - interval '31 days')
    `);
    const other = createPurgeRepository(purgeDb, { workspaceId: 'ws_other' });
    expect(await other.purgePrismBatch(30, 100)).toBe(false);
    expect(await createPurgeRepository(purgeDb).purgePrismBatch(30, 100)).toBe(false);
    const left = await ungranted.pool.query('SELECT id FROM prism.requests ORDER BY id');
    expect(left.rows).toEqual([{ id: 'old-other' }]);
  } finally {
    await purgeDb.destroy();
    await ungranted.drop();
  }
}, 60_000);

it('REQ-596: before Prism 0029 the default workspace still purges and another workspace is skipped', async () => {
  const legacy = await createPrismDb();
  const url = new URL(legacy.url);
  url.searchParams.set('options', '-c role=relay_purge');
  const purgePool = new pg.Pool({ connectionString: url.toString() });
  purgePool.on('error', () => undefined);
  const purgeDb = createDb(purgePool);
  try {
    await legacy.pool.query(`
      DROP FUNCTION prism.purge_retention_batch(text, integer, integer);
      INSERT INTO prism.requests (id, workspace_id, status, latency_ms, created_at)
      VALUES ('old-default', 'ws_default', 200, 0, now() - interval '31 days'),
             ('old-other', 'ws_other', 200, 0, now() - interval '31 days')
    `);
    const other = createPurgeRepository(purgeDb, { workspaceId: 'ws_other' });
    expect(await other.purgePrismBatch(30, 100)).toBe(false);
    expect(await createPurgeRepository(purgeDb).purgePrismBatch(30, 100)).toBe(false);
    const left = await legacy.pool.query('SELECT id FROM prism.requests ORDER BY id');
    expect(left.rows).toEqual([{ id: 'old-other' }]);
  } finally {
    await purgeDb.destroy();
    await legacy.drop();
  }
}, 60_000);
