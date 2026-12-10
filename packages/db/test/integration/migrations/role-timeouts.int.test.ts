import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

const ROLES = ['relay_api', 'relay_worker', 'relay_purge'] as const;

/** Connects as `role` itself, made a login for the test, with optional startup options. */
async function showAs(role: string, options?: string): Promise<string> {
  const password = randomBytes(12).toString('hex');
  await db.pool.query(`ALTER ROLE ${role} LOGIN PASSWORD '${password}'`);
  const url = new URL(db.url);
  url.username = role;
  url.password = password;
  const client = new pg.Client({
    connectionString: url.toString(),
    ...(options === undefined ? {} : { options }),
  });
  try {
    await client.connect();
    const res = await client.query<{ statement_timeout: string }>('SHOW statement_timeout');
    return res.rows[0]?.statement_timeout ?? '';
  } finally {
    await client.end().catch(() => undefined);
    // The group roles are NOLOGIN in every deployment (0005); put that back.
    await db.pool.query(`ALTER ROLE ${role} NOLOGIN PASSWORD NULL`);
  }
}

describe('role statement_timeout defaults', () => {
  it('REQ-746: each app role carries a 5s statement_timeout default after migrate', async () => {
    const { rows } = await db.pool.query<{ rolname: string; rolconfig: string[] }>(
      `SELECT rolname, rolconfig FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
      [ROLES],
    );
    expect(rows.map((r) => r.rolname)).toEqual(['relay_api', 'relay_purge', 'relay_worker']);
    for (const row of rows) expect(row.rolconfig).toContain('statement_timeout=5s');
  });

  it.each(ROLES)(
    'REQ-746: a fresh %s session with no startup parameter sees 5s, and a client value still wins',
    async (role) => {
      expect(await showAs(role)).toBe('5s');
      expect(await showAs(role, '-c statement_timeout=1500')).toBe('1500ms');
    },
  );
});
