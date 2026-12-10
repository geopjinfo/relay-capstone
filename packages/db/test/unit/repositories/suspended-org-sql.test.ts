import { readFileSync } from 'node:fs';
import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { expect, it, vi } from 'vitest';
import { createEvalWorkRepository, type Database } from '@relay/db';

// REQ-780 (D-2268, D-2269): multi mode leaves suspended orgs out of the eval claim and of the
// queue counts; single mode sends the statements it sent before. Those are pinned as SQL text in
// fixtures/, captured from main before the change.

async function statementsOf(run: (db: Kysely<Database>) => Promise<unknown>): Promise<string[]> {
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
    await run(db);
    return queries;
  } finally {
    await db.destroy();
  }
}

/** A statement as main sent it; the fixture ends with the newline the editor adds. */
const pinned = (name: string): string =>
  readFileSync(new URL(`fixtures/${name}.single.sql`, import.meta.url), 'utf8').replace(/\n$/, '');

const evalClaim = async (options?: {
  readonly routes: boolean;
  readonly skipSuspendedOrgs?: boolean;
}): Promise<string | undefined> => {
  const sent = await statementsOf((db) =>
    createEvalWorkRepository(db, '*').claim('w1', 60, options),
  );
  // The dummy driver returns no row, so the claim stops after its one statement.
  return sent.find((q) => q.includes('WITH due AS'));
};

it('REQ-780: single mode sends the eval claim byte for byte as before suspension', async () => {
  const before = pinned('eval-claim');
  expect(await evalClaim({ routes: true })).toBe(before);
  expect(await evalClaim({ routes: false })).toBe(before);
  expect(await evalClaim()).toBe(before);
  expect(await evalClaim({ routes: true, skipSuspendedOrgs: false })).toBe(before);
  expect(before).not.toMatch(/suspend/);
});

it("REQ-780: multi mode's eval claim passes over suspended orgs' runs, queued or expired, with SKIP LOCKED", async () => {
  const claim = await evalClaim({ routes: true, skipSuspendedOrgs: true });
  // One condition on the due probe covers queued runs and expired leases alike.
  expect(
    claim?.match(
      /r\.workspace_id <> ALL \(\(SELECT relay_suspended_workspace_ids\(\)\)::text\[\]\)/g,
    ),
  ).toHaveLength(1);
  expect(claim).toMatch(/relay_suspended_workspace_ids[\s\S]*FOR UPDATE SKIP LOCKED/);
  expect(claim?.replace(/\n\s+AND r\.workspace_id <> ALL [^\n]+/, '')).toBe(pinned('eval-claim'));
});
