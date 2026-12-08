import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { expect, it, vi } from 'vitest';
import { createJobRepository, type Database } from '@relay/db';

// REQ-264 (D-1695): with RELAY_CONCURRENCY_KEYS off, and always under graded, the worker claims
// with the statements REQ-263/265/644/645 shipped. Their text is pinned here, so a keyed-claim
// change that leaks into them fails before it reaches a drill. Update a hash only with a signed-off
// change to the graded claim.
const PINNED = {
  claimNext: '37236e095e152ff248635839ef0055436dfc8be72392ea4e8dc887b7f8d29ae2',
  claimBatch: 'f6373abad8017a27fb4637a5c98db6d66836c9920d4cb39d966c972415173072',
};

async function statementsOf(
  run: (repo: ReturnType<typeof createJobRepository>) => Promise<unknown>,
): Promise<string[]> {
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
    await run(createJobRepository(db));
    return queries;
  } finally {
    await db.destroy();
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

it('REQ-264: the flag-off claim statements are byte for byte the ones before concurrency keys', async () => {
  const next = await statementsOf((repo) => repo.claimNext('w1', 20_000, ['priority_credit']));
  // The dummy driver returns no row, so claimNext stops after its one statement.
  expect(next).toHaveLength(1);
  expect(next[0]).not.toMatch(/concurrency|advisory/);
  const batch = await statementsOf((repo) => repo.claimBatch('w1', 20_000, 4, []));
  expect(batch).toHaveLength(1);
  expect(batch[0]).not.toMatch(/concurrency|advisory/);
  expect({ claimNext: sha256(next[0] ?? ''), claimBatch: sha256(batch[0] ?? '') }).toEqual(PINNED);
});

it('REQ-266: the flag-off claim statements read no throttle and keep their REQ-264 pins', async () => {
  const next = await statementsOf((repo) => repo.claimNext('w1', 20_000, ['priority_credit']));
  const batch = await statementsOf((repo) => repo.claimBatch('w1', 20_000, 4, []));
  for (const statement of [...next, ...batch]) expect(statement).not.toMatch(/throttle/);
  expect({ claimNext: sha256(next[0] ?? ''), claimBatch: sha256(batch[0] ?? '') }).toEqual(PINNED);
  // The keyed claim's probe is where the throttle lives.
  const keyed = await statementsOf((repo) => repo.claimKeyed('w1', 20_000, ['throttle_keys']));
  expect(keyed[0]).toMatch(/throttle_load/);
});

it('REQ-264: the keyed claim takes the key lock with the transaction-scoped try variant only', async () => {
  const keyed = await statementsOf((repo) => repo.claimKeyed('w1', 20_000, ['concurrency_keys']));
  expect(keyed).toHaveLength(1);
  expect(keyed[0]).toMatch(/FOR UPDATE OF j SKIP LOCKED/);
  const source = readFileSync(
    new URL('../../../src/repositories/job-repository.ts', import.meta.url),
    'utf8',
  );
  const advisory = [...source.matchAll(/pg_\w*advisory\w*/g)].map((m) => m[0]);
  expect(new Set(advisory)).toEqual(new Set(['pg_try_advisory_xact_lock']));
});
