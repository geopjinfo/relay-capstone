import { readFileSync } from 'node:fs';
import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { expect, it, vi } from 'vitest';
import {
  createEvalWorkRepository,
  createJobRepository,
  type ClaimFilter,
  type Database,
} from '@relay/db';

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

const counts = async (filter?: ClaimFilter) => {
  const [depth] = await statementsOf((db) => createJobRepository(db).depthByState(filter));
  // The dummy driver returns no row, which the count's parse refuses after the statement is sent.
  const [due] = await statementsOf((db) =>
    expect(createJobRepository(db).countDueOrLeased(filter)).rejects.toThrow(),
  );
  const [orgDue] = await statementsOf((db) => createJobRepository(db).dueByOrg(5, filter));
  return { depth, due, orgDue };
};

it('REQ-643, REQ-780: single mode sends the queue depth, KEDA due count and org due reads as before suspension', async () => {
  const before = {
    depth: pinned('queue-depth'),
    due: pinned('due-or-leased'),
    orgDue: pinned('org-due'),
  };
  expect(await counts()).toEqual(before);
  expect(await counts({ skipSuspendedOrgs: false })).toEqual(before);
  for (const statement of Object.values(before)) expect(statement).not.toMatch(/suspend/);
});

it("REQ-780: multi mode's queue depth and KEDA due count leave out suspended orgs, a live lease aside", async () => {
  const { depth, due } = await counts({ skipSuspendedOrgs: true });
  expect(depth?.match(/relay_suspended_org_ids/g)).toHaveLength(1);
  // A lease a worker still holds is work on a worker, suspended or not.
  expect(depth).toMatch(
    /org_id <> ALL \(\(SELECT relay_suspended_org_ids\(\)\)::text\[\]\)\s+OR \(?"?state"? = 'leased' AND "?lease_expires_at"? > now\(\)\)/,
  );
  // The due count stays bounded: the trigger's scan, unfiltered, with room for what is taken off,
  // less the suspended orgs' due jobs (per org, from the org index) and expired leases, capped.
  expect(due).toMatch(
    /^SELECT GREATEST\(LEAST\(t\.n - s\.n, 100000\), 0\) AS count\s+FROM \(SELECT count\(\*\) AS n FROM \(SELECT 1 FROM jobs WHERE state = 'leased'\s+OR \(state = 'ready' AND run_at <= now\(\)\s+AND run_at \+ priority_ms \* interval '1 millisecond' <= now\(\)\)\s+LIMIT 200000\) AS work\) t,/,
  );
  expect(due?.match(/relay_suspended_org_ids/g)).toHaveLength(2);
  expect(due).toMatch(
    /unnest\(\(SELECT relay_suspended_org_ids\(\)\)::text\[\]\) AS o\(org_id\)\s+CROSS JOIN LATERAL \(SELECT 1 FROM jobs j\s+WHERE j\.state = 'ready' AND j\.org_id = o\.org_id AND j\.run_at <= now\(\)\s+AND j\.run_at \+ j\.priority_ms \* interval '1 millisecond' <= now\(\)\s+LIMIT 100000\) d/,
  );
  expect(due).toMatch(
    /j\.state = 'leased' AND j\.lease_expires_at <= now\(\)\s+AND j\.org_id = ANY \(\(SELECT relay_suspended_org_ids\(\)\)::text\[\]\)\)\s+LIMIT 100000\) AS held\) s$/,
  );
  // No per-job suspension check, which would read a suspended backlog in full.
  expect(due).not.toMatch(/org_id <> ALL/);
});

it('REQ-780: multi mode drops a suspended org from relay_org_jobs_due before counting its jobs', async () => {
  const { orgDue } = await counts({ skipSuspendedOrgs: true });
  // Once in the first org's count and once in the walk's, each on the org, not per job.
  expect(
    orgDue?.match(
      /AND (f|nx)\.org_id <> ALL \(\(SELECT relay_suspended_org_ids\(\)\)::text\[\]\)/g,
    ),
  ).toHaveLength(2);
  expect(orgDue).not.toMatch(/j\.org_id <> ALL/);
});
