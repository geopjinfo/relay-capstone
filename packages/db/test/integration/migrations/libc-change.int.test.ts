import { describe, expect, it } from 'vitest';
import { migrate } from '@relay/db';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

describe('libc change before migrating', () => {
  it('REQ-475: migrate rebuilds the indexes of a database made under a libc with no collation version, once', async () => {
    const db = await createTestDatabase();
    try {
      const version = `SELECT datcollversion AS v FROM pg_database WHERE datname = current_database()`;
      const before = (await db.pool.query<{ v: string | null }>(version)).rows[0]?.v;
      expect(before).not.toBeNull();
      // What a volume made by the Alpine image looks like: musl reported no version.
      await db.pool.query(
        `UPDATE pg_database SET datcollversion = NULL WHERE datname = current_database()`,
      );
      const logs: string[] = [];
      expect(await migrate({ databaseUrl: db.url, log: (m) => logs.push(m) })).toEqual([]);
      expect(logs.join('\n')).toMatch(
        /rebuilding indexes of relay_test_\w+: it was made under a libc with no collation version/,
      );
      expect((await db.pool.query<{ v: string | null }>(version)).rows[0]?.v).toBe(before);

      const again: string[] = [];
      await migrate({ databaseUrl: db.url, log: (m) => again.push(m) });
      expect(again.join('\n')).not.toMatch(/rebuilding indexes/);
    } finally {
      await db.drop();
    }
  });
});
