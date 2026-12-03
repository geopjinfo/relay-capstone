import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, createRepositories, type Database } from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-263 (D-401): the ready probe walks its index in order even with a deep backlog. REQ-644
// allows a sort by expiry for the leased probe only. The SAD section 2 budget is 10 ms.
const DUE_JOBS = 5_000;
const CLAIM_BUDGET_MS = 10;
const SEED_TIMEOUT_MS = 60_000;

let db: TestDatabase;
let pool: pg.Pool;
let wf: string;

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Loops'?: number;
  readonly 'Sort Key'?: readonly string[];
  readonly Plans?: readonly PlanNode[];
}
interface ExplainResult {
  readonly Plan: PlanNode;
  readonly 'Execution Time': number;
}

const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

function expectClaimPlanWithinBudget(plan: ExplainResult): void {
  const all = nodes(plan.Plan);
  expect(all.filter((node) => node['Node Type'] === 'Seq Scan')).toEqual([]);
  for (const node of all.filter((entry) => entry['Node Type'] === 'Sort')) {
    expect(node['Sort Key']).toEqual([expect.stringMatching(/(?:^|\.)lease_expires_at$/)]);
  }
  expect(plan['Execution Time']).toBeLessThan(CLAIM_BUDGET_MS);
}

class RolledBack extends Error {}

/** The claim's statement as the repository sends it, captured in a rolled-back transaction. */
async function claimSql(): Promise<CompiledQuery> {
  const seen: CompiledQuery[] = [];
  const kdb = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    log: (event) => {
      if (event.level === 'query') seen.push(event.query);
    },
  });
  await kdb
    .transaction()
    .execute(async (trx) => {
      await createRepositories(trx).jobs.claimNext('w-depth', 20_000);
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
  const claim = seen.find((q) => q.sql.includes('SKIP LOCKED'));
  if (claim === undefined) throw new Error('claimNext sent no SKIP LOCKED statement');
  return claim;
}

async function explain(query: CompiledQuery): Promise<ExplainResult> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query<{ 'QUERY PLAN': readonly ExplainResult[] }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`,
      [...query.parameters],
    );
    const plan = res.rows[0]?.['QUERY PLAN'][0];
    if (plan === undefined) throw new Error('EXPLAIN returned no plan');
    return plan;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/** Claims through the repository and commits, as a worker would. */
async function claim(): Promise<{ runId: string; reclaimed: boolean } | null> {
  const kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return kdb.transaction().execute(async (trx) => {
    const c = await createRepositories(trx).jobs.claimNext('w-depth', 20_000);
    return c === null ? null : { runId: c.lease.runId, reclaimed: c.lease.reclaimed };
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  wf = await insertWorkflow(db.pool);
  // A deep backlog: due jobs a second to a minute old, the oldest named so the test can find it.
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id)
     SELECT 'run_due_' || lpad(g::text, 5, '0'), w.id, w.definition, 'queued', 'manual', md5(g::text)
       FROM generate_series(1, $1) g, workflows w WHERE w.id = $2`,
    [DUE_JOBS, wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at)
     SELECT id, 'ready', now() - interval '1 second'
                         - (($1 - substr(id, 9)::int) * interval '10 milliseconds')
       FROM runs WHERE id LIKE 'run_due_%'`,
    [DUE_JOBS],
  );
  // A terminal run whose job is still ready sorts first and must be walked past.
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       finished_at)
     SELECT 'run_ended', w.id, w.definition, 'cancelled', 'manual', md5('ended'), now()
       FROM workflows w WHERE w.id = $1`,
    [wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at) VALUES ('run_ended', 'ready', now() - interval '1 hour')`,
  );
  // One crashed worker's lease, expired, on a run made due after every ready job.
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       started_at)
     SELECT 'run_crashed', w.id, w.definition, 'running', 'manual', md5('crashed'), now()
       FROM workflows w WHERE w.id = $1`,
    [wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, lease_owner, lease_expires_at, lease_version, claims)
     VALUES ('run_crashed', 'leased', now() - interval '500 milliseconds', 'w-dead',
             now() - interval '1 second', 1, 1)`,
  );
  await db.pool.query('VACUUM ANALYZE jobs');
  await db.pool.query('ANALYZE runs');
}, SEED_TIMEOUT_MS);
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('claim at a deep backlog (REQ-263)', () => {
  it('REQ-644: the claim uses both partial indexes and sorts only by lease expiry within the REQ-263 budget', async () => {
    const plan = await explain(await claimSql());
    const all = nodes(plan.Plan);
    expectClaimPlanWithinBudget(plan);
    const indexScans = all.filter((n) => /Index Scan/.test(n['Node Type']));
    const ready = indexScans.find((n) => n['Index Name'] === 'jobs_ready_run_at_idx');
    const leased = indexScans.find((n) => n['Index Name'] === 'jobs_leased_run_at_idx');
    expect(ready?.['Node Type']).toBe('Index Scan');
    expect(leased?.['Node Type']).toBe('Index Scan');
    // The expired lease answers the claim, so the ready probe never runs: it would lock, and the
    // update would lease, a second job (D-401).
    expect(ready?.['Actual Loops']).toBe(0);
  });

  it('REQ-263: an expired lease is claimed first, then due ready jobs oldest first, past a terminal run', async () => {
    expect(await claim()).toEqual({ runId: 'run_crashed', reclaimed: true });
    // One claim leases one job.
    const held = await db.pool.query(`SELECT run_id FROM jobs WHERE lease_owner = 'w-depth'`);
    expect(held.rows).toEqual([{ run_id: 'run_crashed' }]);
    // With no expired lease left, the ready probe alone answers within budget.
    expectClaimPlanWithinBudget(await explain(await claimSql()));
    expect(await claim()).toEqual({ runId: 'run_due_00001', reclaimed: false });
    expect(await claim()).toEqual({ runId: 'run_due_00002', reclaimed: false });
  });

  it('REQ-644: reclaim picks the oldest expiry even when the leased index visits it later', async () => {
    const earlierDue = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -60_000 });
    const earlierExpiry = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w-dead', lease_version = 1,
                       lease_expires_at = now() - CASE WHEN run_id = $1 THEN interval '1 hour'
                                                       ELSE interval '1 minute' END
        WHERE run_id IN ($1, $2)`,
      [earlierExpiry, earlierDue],
    );
    expect(await claim()).toEqual({ runId: earlierExpiry, reclaimed: true });
    expect(await claim()).toEqual({ runId: earlierDue, reclaimed: true });
  });

  it('REQ-263: an expired lease on a terminal run, or one a worker held, is passed over for ready work', async () => {
    // A terminal run's expired lease is never taken.
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                         finished_at)
       SELECT 'run_ended_leased', w.id, w.definition, 'failed', 'manual', md5('el'), now()
         FROM workflows w WHERE w.id = $1`,
      [wf],
    );
    await db.pool.query(
      `INSERT INTO jobs (run_id, state, run_at, lease_owner, lease_expires_at, lease_version)
       VALUES ('run_ended_leased', 'leased', now() - interval '1 hour', 'w-dead',
               now() - interval '1 hour', 1)`,
    );
    // A live run's expired lease that another worker is claiming right now (row locked).
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                         started_at)
       SELECT 'run_contended', w.id, w.definition, 'running', 'manual', md5('ct'), now()
         FROM workflows w WHERE w.id = $1`,
      [wf],
    );
    await db.pool.query(
      `INSERT INTO jobs (run_id, state, run_at, lease_owner, lease_expires_at, lease_version)
       VALUES ('run_contended', 'leased', now() - interval '1 hour', 'w-dead',
               now() - interval '1 hour', 1)`,
    );
    const other = await db.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT 1 FROM jobs WHERE run_id = 'run_contended' FOR UPDATE`);
      // SKIP LOCKED: the expired probe finds nothing it can take, so the ready probe answers.
      expect(await claim()).toEqual({ runId: 'run_due_00003', reclaimed: false });
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    // Released, the live run's expired lease goes first; the terminal one never does.
    expect(await claim()).toEqual({ runId: 'run_contended', reclaimed: true });
    expect(await claim()).toEqual({ runId: 'run_due_00004', reclaimed: false });
  });

  it('REQ-265: high runs in a retry wait shorter than their credit are walked past, within budget', async () => {
    // An outage on a high workflow's upstream: 2,000 high runs back off for 5 s with 60 s of
    // credit, so their run_at is 55 s in the past, ahead of every normal due job in the index,
    // but none is due.
    const waiting = 2_000;
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id)
       SELECT 'run_high_' || lpad(g::text, 5, '0'), w.id, w.definition, 'running', 'manual',
              md5('high' || g)
         FROM generate_series(1, $1) g, workflows w WHERE w.id = $2`,
      [waiting, wf],
    );
    await db.pool.query(
      `INSERT INTO jobs (run_id, state, run_at, priority_ms)
       SELECT id, 'ready', now() - interval '55 seconds', 60000
         FROM runs WHERE id LIKE 'run_high_%'`,
    );
    await db.pool.query('VACUUM ANALYZE jobs');
    expectClaimPlanWithinBudget(await explain(await claimSql()));
    // None is due yet, so a normal job still answers.
    const next = await claim();
    expect(next?.runId).toMatch(/^run_due_/);
    expect(next?.reclaimed).toBe(false);
  });
});
