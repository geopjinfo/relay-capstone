import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-719, REQ-574 (#1292): the demo mock GitHub ledger on a database the old controller already
// made it in, and the checks 0211 puts on the cluster-wide relay_demo_mock role.
const MIGRATIONS = new URL('../../../migrations/', import.meta.url);

let old: TestDatabase;
let login: string;
beforeAll(async () => {
  old = await createTestDatabase({ empty: true });
  login = `relay_demo_mock_login_${randomUUID().replaceAll('-', '')}`;
});
afterAll(async () => {
  await old.pool.query(`DROP ROLE IF EXISTS ${login}`);
  await old.drop();
});

const files = async (): Promise<string[]> => (await readdir(MIGRATIONS)).sort();

it('REQ-574: a ledger the old controller made keeps its rows across 0209 and 0211, and the role login replays them', async () => {
  const all = await files();
  await migrate({ databaseUrl: old.url, count: all.indexOf('0209_demo_mock_ledger_role.sql') });
  // What the controller ran at start before 0209, as the same owner login.
  await old.pool.query(`CREATE SCHEMA IF NOT EXISTS demo_mock;
    CREATE TABLE IF NOT EXISTS demo_mock.github_calls (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      idempotency_key text UNIQUE,
      method text NOT NULL,
      path text NOT NULL,
      request_hash text NOT NULL,
      status integer NOT NULL,
      body jsonb,
      sample text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO demo_mock.github_calls (idempotency_key, method, path, request_hash, status, body, sample)
      VALUES ('run_old:4', 'POST', '/repos/o/r/pulls', 'h', 201, '{"number": 813}', 'Rollback approved')`);
  const applied = await migrate({ databaseUrl: old.url });
  expect(applied.slice(0, 3)).toEqual([
    '0209_demo_mock_ledger_role',
    '0210_api_key_tenant_fixed',
    '0211_demo_mock_ledger_prune',
  ]);

  const password = randomBytes(16).toString('hex');
  await old.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_demo_mock`);
  const url = new URL(old.url);
  url.username = login;
  url.password = password;
  const as = new pg.Client({ connectionString: url.toString() });
  await as.connect();
  try {
    expect(
      (
        await as.query(
          `SELECT status, body FROM demo_mock.github_calls WHERE idempotency_key = 'run_old:4'`,
        )
      ).rows,
    ).toEqual([{ status: 201, body: { number: 813 } }]);
    // The kept row is unexpired, so the login can't drop it to record another answer.
    expect((await as.query('DELETE FROM demo_mock.github_calls')).rowCount).toBe(0);
  } finally {
    await as.end();
  }
  expect(
    (await old.pool.query('SELECT count(*)::int AS n FROM demo_mock.github_calls')).rows,
  ).toEqual([{ n: 1 }]);
});

it('REQ-719: 0211 refuses a relay_demo_mock role that can log in or holds more than the ledger', async () => {
  const sql = await readFile(new URL('0211_demo_mock_ledger_prune.sql', MIGRATIONS), 'utf8');
  const scratch = await createTestDatabase({ empty: true });
  try {
    const all = await files();
    await migrate({
      databaseUrl: scratch.url,
      count: all.indexOf('0211_demo_mock_ledger_prune.sql'),
    });
    // The role is cluster-wide and other test files share it, so each change is made and rolled
    // back inside one transaction no other session can see.
    for (const unsafe of [
      'ALTER ROLE relay_demo_mock LOGIN',
      'ALTER ROLE relay_demo_mock SUPERUSER',
      'ALTER ROLE relay_demo_mock CREATEROLE',
      'ALTER ROLE relay_demo_mock BYPASSRLS',
      'GRANT pg_read_all_data TO relay_demo_mock',
    ]) {
      const c = await scratch.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(unsafe);
        await expect(c.query(sql), unsafe).rejects.toThrow(
          'relay_demo_mock must be NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS and a member of no role',
        );
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    }
    // The safe role as 0209 made it passes.
    expect(await migrate({ databaseUrl: scratch.url, count: 1 })).toEqual([
      '0211_demo_mock_ledger_prune',
    ]);
  } finally {
    await scratch.drop();
  }
});
