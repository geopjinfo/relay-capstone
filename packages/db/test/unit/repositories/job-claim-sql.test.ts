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

// REQ-780 part two (D-2265): single mode passes no claim filter, and all four claims then send
// the statements they sent before suspension stopped the claim. Pinned from main before the change.
const SINGLE_MODE_PINNED = {
  ...PINNED,
  claimKeyed: '3183422fdf3c82780a7439e9529bd7925df81c3ff81acf6e9955214f5ce9a50e',
  claimFair: '3e841a20649e346208d11ec8446ab22195443891c50a4f5e9ec227b909a48a41',
};

it('REQ-780: single mode sends every claim statement byte for byte as before suspension', async () => {
  const [next] = await statementsOf((repo) => repo.claimNext('w1', 20_000, ['priority_credit']));
  const [batch] = await statementsOf((repo) => repo.claimBatch('w1', 20_000, 4, []));
  const [keyed] = await statementsOf((repo) => repo.claimKeyed('w1', 20_000, ['throttle_keys']));
  const [fair] = await statementsOf((repo) => repo.claimFair('w1', 20_000, null, []));
  const off = { skipSuspendedOrgs: false };
  const [fairOff] = await statementsOf((repo) => repo.claimFair('w1', 20_000, null, [], off));
  expect(fairOff).toBe(fair);
  for (const statement of [next, batch, keyed, fair]) {
    expect(statement).not.toMatch(/suspend/);
  }
  expect({
    claimNext: sha256(next ?? ''),
    claimBatch: sha256(batch ?? ''),
    claimKeyed: sha256(keyed ?? ''),
    claimFair: sha256(fair ?? ''),
  }).toEqual(SINGLE_MODE_PINNED);
});

it('REQ-780: multi mode adds the suspended-org filter to every claim, on the fair claim once per org', async () => {
  const on = { skipSuspendedOrgs: true };
  const [next] = await statementsOf((repo) => repo.claimNext('w1', 20_000, [], on));
  const [batch] = await statementsOf((repo) => repo.claimBatch('w1', 20_000, 4, [], on));
  const [keyed] = await statementsOf((repo) => repo.claimKeyed('w1', 20_000, [], on));
  const [fair] = await statementsOf((repo) => repo.claimFair('w1', 20_000, null, [], on));
  // The expired probe and the ready probe each skip suspended orgs.
  for (const statement of [next, batch, keyed]) {
    expect(
      statement?.match(/j\.org_id <> ALL \(\(SELECT relay_suspended_org_ids\(\)\)::text\[\]\)/g),
    ).toHaveLength(2);
  }
  // The fair claim drops a suspended org from its org list, so its lateral probe never runs.
  expect(fair?.match(/relay_suspended_org_ids/g)).toHaveLength(2);
  expect(fair).toMatch(/o\.org_id <> ALL \(\(SELECT relay_suspended_org_ids\(\)\)::text\[\]\)/);
  expect(fair).toMatch(/FOR UPDATE OF j SKIP LOCKED[\s\S]*FOR UPDATE OF j SKIP LOCKED/);
});

it('REQ-744: plan caps add the running cap to the fair claim once, and to nothing else', async () => {
  const [fair] = await statementsOf((repo) => repo.claimFair('w1', 20_000, null, []));
  const [capped] = await statementsOf((repo) =>
    repo.claimFair('w1', 20_000, null, [], undefined, true),
  );
  const [off] = await statementsOf((repo) =>
    repo.claimFair('w1', 20_000, null, [], undefined, false),
  );
  expect(off).toBe(fair);
  const [next] = await statementsOf((repo) => repo.claimNext('w1', 20_000, []));
  const [batch] = await statementsOf((repo) => repo.claimBatch('w1', 20_000, 4, []));
  const [keyed] = await statementsOf((repo) => repo.claimKeyed('w1', 20_000, []));
  for (const statement of [fair, next, batch, keyed]) {
    expect(statement).not.toMatch(/relay_org_running_cap/);
  }
  expect(capped?.match(/relay_org_running_cap\(o\.org_id\)/g)).toHaveLength(1);
  expect(capped).toMatch(/FOR UPDATE OF j SKIP LOCKED[\s\S]*FOR UPDATE OF j SKIP LOCKED/);
});
