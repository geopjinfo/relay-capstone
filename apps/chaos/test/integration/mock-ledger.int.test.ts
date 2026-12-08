import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import {
  ensureMockLedger,
  pgMockLedger,
  pruneMockLedger,
  requestHash,
  type LedgerEntry,
} from '../../src/mock-ledger.js';

// REQ-574 against real Postgres: one key executes once, however many requests race on it and
// whether or not the controller restarted in between.
let db: TestDatabase;
// The controller's own pool, as main.ts opens it; "restarting" means opening a new one.
let pool: pg.Pool;
const open = (): pg.Pool => {
  const p = new pg.Pool({ connectionString: db.url, max: 4, statement_timeout: 5_000 });
  p.on('error', () => undefined);
  return p;
};

beforeAll(async () => {
  db = await createTestDatabase();
  pool = open();
  await ensureMockLedger(pool);
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

const entry = (key: string | undefined, pr = '812'): LedgerEntry => ({
  idempotencyKey: key,
  method: 'POST',
  path: '/repos/example-org/shop/pulls',
  request: { title: `Revert #${pr}`, head: `revert-${pr}`, base: 'main', body: 'summary' },
  status: 201,
  body: { number: 813, html_url: 'https://github.com/example-org/shop/pull/813' },
  sample: 'Rollback approved',
});

const rowsFor = async (key: string): Promise<number> =>
  Number(
    (
      await db.pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM demo_mock.github_calls WHERE idempotency_key = $1',
        [key],
      )
    ).rows[0]?.n,
  );

describe('REQ-574: the mock GitHub ledger in Postgres', () => {
  it('REQ-574: making the ledger twice, or from two controllers at once, is harmless', async () => {
    const other = open();
    try {
      await Promise.all([ensureMockLedger(pool), ensureMockLedger(other)]);
    } finally {
      await other.end();
    }
    const t = await db.pool.query("SELECT to_regclass('demo_mock.github_calls') AS t");
    expect(t.rows[0]).toEqual({ t: 'demo_mock.github_calls' });
  });

  it('REQ-574: a row holds the key, method, path, request hash, status, body, sample and time', async () => {
    const key = `run_${randomUUID()}:4`;
    const e = entry(key);
    await pgMockLedger(pool).record(e);
    const row: unknown = (
      await db.pool.query(
        `SELECT idempotency_key, method, path, request_hash, status, body, sample,
                created_at > now() - interval '1 minute' AS recent
           FROM demo_mock.github_calls WHERE idempotency_key = $1`,
        [key],
      )
    ).rows[0];
    expect(row).toEqual({
      idempotency_key: key,
      method: 'POST',
      path: '/repos/example-org/shop/pulls',
      request_hash: requestHash('POST', '/repos/example-org/shop/pulls', e.request),
      status: 201,
      body: e.body,
      sample: 'Rollback approved',
      recent: true,
    });
  });

  it('REQ-574: fifty concurrent requests with one key leave one row and get one answer', async () => {
    const key = `run_${randomUUID()}:4`;
    // Two pools, as two controller processes would be, so the race is across connections.
    const other = open();
    try {
      const a = pgMockLedger(pool);
      const b = pgMockLedger(other);
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? a : b).record(entry(key))),
      );
      expect(results.filter((r) => r.kind === 'stored')).toHaveLength(1);
      expect(results.filter((r) => r.kind === 'replayed')).toHaveLength(49);
      for (const r of results)
        if (r.kind === 'replayed')
          expect(r).toEqual({ kind: 'replayed', status: 201, body: entry(key).body });
    } finally {
      await other.end();
    }
    expect(await rowsFor(key)).toBe(1);
  });

  it('REQ-574: an answer stored before a restart replays after it', async () => {
    const key = `run_${randomUUID()}:4`;
    expect(await pgMockLedger(pool).record(entry(key))).toEqual({ kind: 'stored' });
    const restarted = open();
    try {
      await ensureMockLedger(restarted);
      expect(await pgMockLedger(restarted).record(entry(key))).toEqual({
        kind: 'replayed',
        status: 201,
        body: entry(key).body,
      });
    } finally {
      await restarted.end();
    }
    expect(await rowsFor(key)).toBe(1);
  });

  it('REQ-574: a request whose insert never committed runs once on its retry', async () => {
    const key = `run_${randomUUID()}:4`;
    // A crash between the insert and its commit: the transaction rolls back with the process.
    const crashed = await pool.connect();
    try {
      await crashed.query('BEGIN');
      await crashed.query(
        `INSERT INTO demo_mock.github_calls (idempotency_key, method, path, request_hash, status, sample)
         VALUES ($1, 'POST', '/x', 'h', 201, 's')`,
        [key],
      );
      await crashed.query('ROLLBACK');
    } finally {
      crashed.release();
    }
    expect(await rowsFor(key)).toBe(0);
    expect(await pgMockLedger(pool).record(entry(key))).toEqual({ kind: 'stored' });
    expect(await rowsFor(key)).toBe(1);
  });

  it('REQ-574: a key reused with another request is refused and stores nothing', async () => {
    const key = `run_${randomUUID()}:4`;
    const ledger = pgMockLedger(pool);
    await ledger.record(entry(key, '812'));
    expect(await ledger.record(entry(key, '790'))).toEqual({ kind: 'key_reused' });
    // Field order is not a different request.
    const reordered = entry(key);
    expect(
      await ledger.record({
        ...reordered,
        request: { body: 'summary', base: 'main', head: 'revert-812', title: 'Revert #812' },
      }),
    ).toMatchObject({ kind: 'replayed' });
    expect(await rowsFor(key)).toBe(1);
  });

  it('REQ-574: requests without a key each leave their own row', async () => {
    const before = Number(
      (await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM demo_mock.github_calls'))
        .rows[0]?.n,
    );
    const ledger = pgMockLedger(pool);
    expect(await ledger.record(entry(undefined))).toEqual({ kind: 'stored' });
    expect(await ledger.record(entry(undefined))).toEqual({ kind: 'stored' });
    const after = Number(
      (await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM demo_mock.github_calls'))
        .rows[0]?.n,
    );
    expect(after - before).toBe(2);
  });

  it('REQ-574: pruning drops only rows past the key lifetime, after which the key runs again', async () => {
    const old = `run_${randomUUID()}:4`;
    const fresh = `run_${randomUUID()}:4`;
    const ledger = pgMockLedger(pool);
    await ledger.record(entry(old));
    await ledger.record(entry(fresh));
    await db.pool.query(
      `UPDATE demo_mock.github_calls SET created_at = now() - interval '25 hours' WHERE idempotency_key = $1`,
      [old],
    );
    expect(await pruneMockLedger(pool, 24)).toBeGreaterThanOrEqual(1);
    expect(await rowsFor(old)).toBe(0);
    expect(await rowsFor(fresh)).toBe(1);
    expect(await ledger.record(entry(old))).toEqual({ kind: 'stored' });
  });
});
