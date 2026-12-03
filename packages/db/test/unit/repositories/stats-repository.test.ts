import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { expect, it, vi } from 'vitest';
import { createStatsRepository, DEFAULT_SCOPE, type Database } from '@relay/db';

it('REQ-238: failure stats put direct time ranges on finished runs and legacy failures', async () => {
  const dialect = new PostgresDialect({
    pool: () => Promise.reject(new Error('the test uses a dummy driver')),
  });
  vi.spyOn(dialect, 'createDriver').mockReturnValue(new DummyDriver());
  const queries: string[] = [];
  const db = new Kysely<Database>({
    dialect,
    log: (event) => {
      queries.push(event.query.sql);
    },
  });
  try {
    await createStatsRepository(db, DEFAULT_SCOPE).failureGroups({
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      workflowId: 'wf_source',
    });
    const query = queries.at(-1);
    expect(query).toMatch(
      /r\.finished_at >= \$\d+::timestamptz AND r\.finished_at < \$\d+::timestamptz/,
    );
    expect(query).toMatch(
      /r\.finished_at IS NULL\s+AND r\.created_at >= \$\d+::timestamptz AND r\.created_at < \$\d+::timestamptz/,
    );
  } finally {
    await db.destroy();
  }
});
