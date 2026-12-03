import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { expect, it, vi } from 'vitest';
import { createRunEventRepository, type Database } from '@relay/db';

it('REQ-238: cursor initialization inserts at the feed head only when absent', async () => {
  const dialect = new PostgresDialect({
    pool: () => Promise.reject(new Error('the test uses a dummy driver')),
  });
  vi.spyOn(dialect, 'createDriver').mockReturnValue(new DummyDriver());
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const db = new Kysely<Database>({
    dialect,
    log: (event) => {
      queries.push(event.query);
    },
  });
  try {
    await createRunEventRepository(db).initializeCursor('failures');
    expect(queries).toHaveLength(1);
    expect(queries[0]?.parameters).toEqual(['failures', 'failures']);
    expect(queries[0]?.sql.replace(/\s+/g, ' ').trim()).toBe(
      'INSERT INTO run_event_cursors (name, xact_id, event_id) ' +
        'SELECT $1, head.xact_id, head.event_id FROM relay_run_events_head() AS head ' +
        'WHERE NOT EXISTS (SELECT 1 FROM run_event_cursors WHERE name = $2) ' +
        'ON CONFLICT (name) DO NOTHING',
    );
  } finally {
    await db.destroy();
  }
});
