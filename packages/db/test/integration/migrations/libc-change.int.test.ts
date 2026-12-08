import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate, reindexAfterLibcChange } from '@relay/db';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

const VERSION = `SELECT datcollversion AS v FROM pg_database WHERE datname = current_database()`;
const FILENODE = `SELECT relfilenode AS f FROM pg_class WHERE relname = 'workflows_pkey'`;

describe('libc change before migrating', () => {
  it('REQ-475: migrate rebuilds the indexes of a database made under a libc with no collation version, once', async () => {
    const db = await createTestDatabase();
    try {
      const before = (await db.pool.query<{ v: string | null }>(VERSION)).rows[0]?.v;
      expect(before).not.toBeNull();
      const node = (await db.pool.query<{ f: string }>(FILENODE)).rows[0]?.f;
      // What a volume made by the Alpine image looks like: musl reported no version.
      await db.pool.query(
        `UPDATE pg_database SET datcollversion = NULL WHERE datname = current_database()`,
      );
      const logs: string[] = [];
      expect(await migrate({ databaseUrl: db.url, log: (m) => logs.push(m) })).toEqual([]);
      expect(logs.join('\n')).toMatch(
        /rebuilding indexes of relay_test_\w+: it was made under a libc with no collation version/,
      );
      // A rebuilt index gets a new file.
      const rebuilt = (await db.pool.query<{ f: string }>(FILENODE)).rows[0]?.f;
      expect(rebuilt).not.toBe(node);
      expect((await db.pool.query<{ v: string | null }>(VERSION)).rows[0]?.v).toBe(before);

      const again: string[] = [];
      await migrate({ databaseUrl: db.url, log: (m) => again.push(m) });
      expect(again.join('\n')).not.toMatch(/rebuilding indexes/);
      expect((await db.pool.query<{ f: string }>(FILENODE)).rows[0]?.f).toBe(rebuilt);
    } finally {
      await db.drop();
    }
  });

  it('REQ-475: a login that is not a superuser is refused before any rebuild, with the steps to run', async () => {
    const db = await createTestDatabase();
    const role = `kb_owner_${randomUUID().replaceAll('-', '')}`;
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    try {
      await db.pool.query(
        `UPDATE pg_database SET datcollversion = NULL WHERE datname = current_database()`,
      );
      const node = (await db.pool.query<{ f: string }>(FILENODE)).rows[0]?.f;
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`SET ROLE ${role}`);
      await expect(reindexAfterLibcChange(client, () => undefined)).rejects.toThrow(
        /must be rebuilt; as a superuser run REINDEX DATABASE/,
      );
      expect((await db.pool.query<{ f: string }>(FILENODE)).rows[0]?.f).toBe(node);
    } finally {
      await client.query('RESET ROLE');
      await client.query(`DROP ROLE IF EXISTS ${role}`);
      await client.end();
      await db.drop();
    }
  });
});
