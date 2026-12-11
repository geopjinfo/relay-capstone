import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import {
  checkMockLedger,
  pgMockLedger,
  pruneMockLedger,
  requestHash,
  type LedgerEntry,
} from '../../src/mock-ledger.js';

// REQ-574 against real Postgres: one key executes once, however many requests race on it and
// whether or not the controller restarted in between. REQ-719 (#1274): the controller's pool is a
// login in relay_demo_mock (migration 0209), never the owner, so every test here also proves that
// role is enough for the ledger. db.pool is the owner, for fixtures and assertions.
let db: TestDatabase;
// The controller's own pool, as main.ts opens it; "restarting" means opening a new one.
let pool: pg.Pool;
const logins: string[] = [];
let ledgerUrl: string;

/** A LOGIN role in `group` (or in none), as the RUNBOOK has the operator create it. */
async function createLogin(group: string | undefined): Promise<string> {
  const name = `relay_demo_mock_login_${randomUUID().replaceAll('-', '')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(
    `CREATE ROLE ${name} LOGIN PASSWORD '${password}'${group === undefined ? '' : ` IN ROLE ${group}`}`,
  );
  logins.push(name);
  const url = new URL(db.url);
  url.username = name;
  url.password = password;
  return url.toString();
}

const open = (url = ledgerUrl): pg.Pool => {
  const p = new pg.Pool({ connectionString: url, max: 4, statement_timeout: 5_000 });
  p.on('error', () => undefined);
  return p;
};

beforeAll(async () => {
  db = await createTestDatabase();
  ledgerUrl = await createLogin('relay_demo_mock');
  pool = open();
  await checkMockLedger(pool);
});

afterAll(async () => {
  await pool.end();
  // Roles are cluster-wide, so ours go before the database does; they own nothing in it.
  for (const login of logins) await db.pool.query(`DROP ROLE ${login}`);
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
  it('REQ-574: the controller refuses to start, naming the migration, when the ledger table is missing', async () => {
    const bare = await createTestDatabase({ empty: true });
    const p = open(bare.url);
    try {
      await expect(checkMockLedger(p)).rejects.toThrow(
        'demo_mock.github_calls is missing: apply migration 0209 before starting the controller',
      );
      // It never makes the schema itself any more.
      const t = await bare.pool.query("SELECT to_regnamespace('demo_mock') AS t");
      expect(t.rows[0]).toEqual({ t: null });
    } finally {
      await p.end();
      await bare.drop();
    }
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
      await checkMockLedger(restarted);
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

describe('REQ-719: the ledger login is least privilege (#1274)', () => {
  it('REQ-719: relay_demo_mock is a NOLOGIN role holding SELECT, INSERT and DELETE on the ledger and nothing else', async () => {
    const role = await db.pool.query(
      `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
         FROM pg_roles WHERE rolname = 'relay_demo_mock'`,
    );
    expect(role.rows).toEqual([
      {
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
      },
    ]);
    const grants = await db.pool.query(
      `SELECT table_schema, table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'relay_demo_mock' ORDER BY 1, 2, 3`,
    );
    expect(grants.rows).toEqual(
      ['DELETE', 'INSERT', 'SELECT'].map((privilege_type) => ({
        table_schema: 'demo_mock',
        table_name: 'github_calls',
        privilege_type,
      })),
    );
  });

  it('REQ-719: the ledger login can not read, write or create anything of Relay', async () => {
    // Every table, view and sequence outside demo_mock and the catalogs, so a later migration's
    // table is covered without a new row here.
    const reach = await db.pool.query<{ rel: string }>(
      `SELECT c.oid::regclass::text AS rel
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
          AND n.nspname NOT IN ('demo_mock', 'pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_toast%'
          AND (has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
               OR (c.relkind = 'S' AND has_sequence_privilege($1, c.oid, 'USAGE, SELECT, UPDATE')))
        ORDER BY 1`,
      [new URL(ledgerUrl).username],
    );
    expect(reach.rows).toEqual([]);
    for (const sql of [
      'SELECT 1 FROM workflows LIMIT 1',
      `INSERT INTO organizations (id, name) VALUES ('org_x', 'x')`,
      `DELETE FROM runs`,
      'CREATE TABLE demo_mock.extra (id int)',
      'CREATE TABLE public.extra (id int)',
      'CREATE SCHEMA extra',
    ])
      await expect(pool.query(sql), sql).rejects.toMatchObject({ code: '42501' });
  });

  it('REQ-719: the ledger login can not rewrite or empty the ledger, only record and prune it', async () => {
    const key = `run_${randomUUID()}:4`;
    await pgMockLedger(pool).record(entry(key));
    for (const sql of [
      `UPDATE demo_mock.github_calls SET status = 200`,
      'TRUNCATE demo_mock.github_calls',
      'DROP TABLE demo_mock.github_calls',
    ])
      await expect(pool.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    expect(await rowsFor(key)).toBe(1);
  });

  it('REQ-719: the ledger login can not delete an unexpired answer to record another for its key', async () => {
    const key = `run_${randomUUID()}:4`;
    const ledger = pgMockLedger(pool);
    await ledger.record(entry(key, '812'));
    const del = await pool.query('DELETE FROM demo_mock.github_calls WHERE idempotency_key = $1', [
      key,
    ]);
    expect(del.rowCount).toBe(0);
    expect(await ledger.record(entry(key, '790'))).toEqual({ kind: 'key_reused' });
    expect(await ledger.record(entry(key, '812'))).toMatchObject({ kind: 'replayed', status: 201 });
    expect(await rowsFor(key)).toBe(1);
  });

  it('REQ-719: the ledger login can not back-date a row into the prune window', async () => {
    await expect(
      pool.query(
        `INSERT INTO demo_mock.github_calls (idempotency_key, method, path, request_hash, status, sample, created_at)
         VALUES ($1, 'POST', '/x', 'h', 201, 's', now() - interval '25 hours')`,
        [`run_${randomUUID()}:4`],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('REQ-719: a login outside relay_demo_mock is refused at start, naming the role to join', async () => {
    const stranger = open(await createLogin(undefined));
    try {
      await expect(checkMockLedger(stranger)).rejects.toThrow(
        "the ledger login can't use schema demo_mock (permission denied for schema demo_mock): make it a member of relay_demo_mock",
      );
    } finally {
      await stranger.end();
    }
  });

  it('REQ-719: a login that can reach the schema but lacks the table grants is refused at start', async () => {
    const url = await createLogin(undefined);
    await db.pool.query(`GRANT USAGE ON SCHEMA demo_mock TO ${new URL(url).username}`);
    const partial = open(url);
    try {
      await expect(checkMockLedger(partial)).rejects.toThrow(
        'the ledger login lacks SELECT, INSERT or DELETE on demo_mock.github_calls: make it a member of relay_demo_mock',
      );
    } finally {
      await partial.end();
      await db.pool.query(`REVOKE USAGE ON SCHEMA demo_mock FROM ${new URL(url).username}`);
    }
  });
});
