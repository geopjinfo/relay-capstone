import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { expect, it, vi } from 'vitest';
import { createRunRepository, type Database } from '@relay/db';

it('REQ-238: the failure source read projects routing columns and holds the workspace row', async () => {
  const dialect = new PostgresDialect({
    pool: () => Promise.reject(new Error('the test uses a dummy driver')),
  });
  vi.spyOn(dialect, 'createDriver').mockReturnValue(new DummyDriver());
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const db = new Kysely<Database>({
    dialect,
    log: ({ query: { sql, parameters } }) => {
      queries.push({ sql, parameters });
    },
  });
  try {
    await expect(
      createRunRepository(db, { workspaceId: 'ws_a' }).loadFailureSource('run_a'),
    ).resolves.toBeNull();
    expect(queries).toEqual([
      {
        sql:
          'select "trigger_type", "definition_snapshot", "error", "finished_at", "input" ' +
          'from "runs" where "id" = $1 and "workspace_id" = $2 for key share',
        parameters: ['run_a', 'ws_a'],
      },
    ]);
  } finally {
    await db.destroy();
  }
});
