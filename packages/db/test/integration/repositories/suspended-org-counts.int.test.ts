import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPool,
  createRepositories,
  type ClaimFilter,
  type Database,
  type JobRepository,
} from '@relay/db';
import { dueOrLeasedLessSuspended } from '../../../src/repositories/job-repository.js';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-780 (D-2269): no multi-mode claim takes a suspended org's due work or expired leases, so
// relay_queue_depth, the KEDA due count (relay_jobs_due_or_leased) and relay_org_jobs_due leave
// them out in multi mode, and the scaler doesn't keep workers for work nobody will claim. A lease
// a worker still holds counts: it is work on a worker. Single mode counts as before.
let db: TestDatabase;
let pool: pg.Pool;
let kdb: Kysely<Database>;
const wfs = new Map<string, string>();
const MULTI: ClaimFilter = { skipSuspendedOrgs: true };
const ORGS = ['a', 'b'] as const;
type Org = (typeof ORGS)[number];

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
  kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  for (const org of ORGS) {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [`org_cn_${org}`]);
    await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [
      `ws_cn_${org}`,
      `org_cn_${org}`,
    ]);
    wfs.set(org, await insertWorkflow(db.pool, { workspaceId: `ws_cn_${org}` }));
  }
});
afterAll(async () => {
  await kdb.destroy();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM org_suspensions');
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM runs');
});

type Kind = 'due' | 'future' | 'parked' | 'live' | 'expired';

/** One job of `org`: due now, due later, parked, or leased with a live or an expired lease. */
async function job(org: Org, kind: Kind): Promise<void> {
  const state =
    kind === 'live' || kind === 'expired' ? 'leased' : kind === 'parked' ? 'parked' : 'ready';
  await db.pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         workspace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace', $3 FROM workflows w
        WHERE w.id = $2
       RETURNING id)
     INSERT INTO jobs (run_id, state, run_at, workspace_id, lease_owner, lease_expires_at)
     SELECT id, $4, now() + $5 * interval '1 second', $3,
            CASE WHEN $4 = 'leased' THEN 'w-cn' END,
            CASE WHEN $4 = 'leased' THEN now() + $6 * interval '1 second' END
       FROM r`,
    [
      `run_${randomUUID()}`,
      wfs.get(org),
      `ws_cn_${org}`,
      state,
      kind === 'future' ? 3_600 : -60,
      kind === 'expired' ? -30 : 30,
    ],
  );
}

/** Every kind of job, once for each org. */
async function fill(): Promise<void> {
  for (const org of ORGS) {
    for (const kind of ['due', 'future', 'parked', 'live', 'expired'] as const)
      await job(org, kind);
  }
}

const suspend = (org: Org) =>
  db.pool.query(
    `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'abuse', 'usr_op')`,
    [`org_cn_${org}`],
  );

interface PlanNode {
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Loops'?: number;
  readonly 'Rows Removed by Filter'?: number;
  readonly Plans?: readonly PlanNode[];
}
const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

/** EXPLAIN ANALYZE of a statement as sent, on the test's owner pool. */
async function explain(query: CompiledQuery): Promise<PlanNode> {
  const res = await db.pool.query<{ 'QUERY PLAN': readonly { Plan: PlanNode }[] }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`,
    [...query.parameters],
  );
  const plan = res.rows[0]?.['QUERY PLAN'][0]?.Plan;
  if (plan === undefined) throw new Error('EXPLAIN returned no plan');
  return plan;
}

/** Rows of `jobs` a plan read, those its filters threw away included. */
const jobRowsRead = (plan: PlanNode): number => {
  const read = (n: PlanNode) => (n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0);
  return nodes(plan)
    .filter((n) => n['Relation Name'] === 'jobs')
    .reduce((sum, n) => sum + read(n) * (n['Actual Loops'] ?? 1), 0);
};

/** `count` due ready jobs of org a, each with its own run, as a deep backlog. */
async function backlog(count: number): Promise<void> {
  // Fresh run ids per call: run_events outlive the runs beforeEach deletes.
  const prefix = `run_cn_deep_${randomUUID()}_`;
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       workspace_id)
     SELECT $3 || g, w.id, w.definition, 'queued', 'manual', 'trace', 'ws_cn_a'
       FROM workflows w, generate_series(1, $2::int) g WHERE w.id = $1`,
    [wfs.get('a'), count, prefix],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, workspace_id)
     SELECT $2 || g, 'ready', now() - interval '1 minute', 'ws_cn_a'
       FROM generate_series(1, $1::int) g`,
    [count, prefix],
  );
}

/** A read as the worker's metrics make it: the worker role, across every workspace. */
function asWorker<T>(read: (jobs: JobRepository) => Promise<T>): Promise<T> {
  return kdb.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE relay_worker`.execute(trx);
    await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
    return read(createRepositories(trx).jobs);
  });
}

describe('queue counts with a suspended org', () => {
  it("REQ-780: in multi mode queue depth leaves out a suspended org's ready, parked and expired jobs, not its live lease", async () => {
    await fill();
    expect(await asWorker((j) => j.depthByState(MULTI))).toEqual({
      ready: 4,
      leased: 4,
      parked: 2,
    });
    await suspend('a');
    // org b: 2 ready, 2 leased, 1 parked; org a: its live lease only.
    expect(await asWorker((j) => j.depthByState(MULTI))).toEqual({
      ready: 2,
      leased: 3,
      parked: 1,
    });
  });

  it("REQ-780: in multi mode the KEDA due count leaves out a suspended org's due jobs and expired leases", async () => {
    await fill();
    // Each org: one due, one live lease, one expired lease.
    expect(await asWorker((j) => j.countDueOrLeased(MULTI))).toBe(6);
    await suspend('a');
    expect(await asWorker((j) => j.countDueOrLeased(MULTI))).toBe(4);
    await suspend('b');
    expect(await asWorker((j) => j.countDueOrLeased(MULTI))).toBe(2);
    await db.pool.query('DELETE FROM org_suspensions');
    expect(await asWorker((j) => j.countDueOrLeased(MULTI))).toBe(6);
  });

  it('REQ-780: in multi mode relay_org_jobs_due leaves a suspended org out, and the rest are ranked as before', async () => {
    for (let i = 0; i < 3; i++) await job('a', 'due');
    await job('b', 'due');
    expect(await asWorker((j) => j.dueByOrg(5, MULTI))).toEqual({
      top: [
        { orgId: 'org_cn_a', due: 3 },
        { orgId: 'org_cn_b', due: 1 },
      ],
      other: 0,
      partial: false,
    });
    await suspend('a');
    expect(await asWorker((j) => j.dueByOrg(5, MULTI))).toEqual({
      top: [{ orgId: 'org_cn_b', due: 1 }],
      other: 0,
      partial: false,
    });
    expect(await asWorker((j) => j.dueByOrg(1, MULTI))).toEqual({
      top: [{ orgId: 'org_cn_b', due: 1 }],
      other: 0,
      partial: false,
    });
  });

  it("REQ-780: relay_org_jobs_due never reads a suspended org's backlog", async () => {
    await backlog(2_000);
    await job('b', 'due');
    await db.pool.query('ANALYZE jobs');
    await suspend('a');
    const sent: CompiledQuery[] = [];
    const logged = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      log: (event) => {
        sent.push(event.query);
      },
    });
    await createRepositories(logged).jobs.dueByOrg(5, MULTI);
    const query = sent[0];
    if (query === undefined) throw new Error('no statement sent');
    const plan = await explain(query);
    const jobRows = nodes(plan)
      .filter((n) => n['Relation Name'] === 'jobs')
      .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 0), 0);
    // The walk's org probes and org b's one job; none of org a's 2,000.
    expect(jobRows).toBeLessThan(20);
  });

  it("REQ-780: the multi-mode KEDA due count never reads a suspended org's backlog in full", async () => {
    await backlog(2_000);
    await job('a', 'expired');
    await job('b', 'due');
    await job('b', 'live');
    await db.pool.query('ANALYZE jobs');
    await suspend('a');
    // Org b's due job and live lease; org a's backlog and expired lease are taken off.
    expect(await asWorker((j) => j.countDueOrLeased(MULTI))).toBe(2);
    expect(await asWorker((j) => j.countDueOrLeased())).toBe(2_003);

    const sent: CompiledQuery[] = [];
    const logged = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      log: (event) => {
        sent.push(event.query);
      },
    });
    await createRepositories(logged).jobs.countDueOrLeased(MULTI);
    const query = sent[0];
    if (query === undefined) throw new Error('no statement sent');
    // The suspended org's due jobs are counted from the org index, up to the cap, not per job.
    const plan = await explain(query);
    expect(nodes(plan).some((n) => n['Index Name'] === 'jobs_ready_org_run_at_idx')).toBe(true);

    // The same statement with caps below the backlog: every read of jobs stops at its cap, so
    // the backlog is never read in full whatever its depth. The real caps are 100,000 each.
    const small = dueOrLeasedLessSuspended({ count: 100, suspended: 50 }).compile(kdb);
    const bounded = await explain(small);
    // The unfiltered scan's 100 + 50, the suspended orgs' 50, the expired lease and slack.
    expect(jobRowsRead(bounded)).toBeLessThan(250);
    // Past the suspended cap the count can only be over, never under the 2 there are.
    const { rows } = await db.pool.query<{ count: string }>(small.sql, [...small.parameters]);
    expect(Number(rows[0]?.count)).toBeGreaterThanOrEqual(2);
    expect(Number(rows[0]?.count)).toBeLessThanOrEqual(100);
  });

  it('REQ-780: single mode (no filter) counts a suspended org as before', async () => {
    await fill();
    await job('a', 'due');
    await suspend('a');
    expect(await asWorker((j) => j.depthByState())).toEqual({ ready: 5, leased: 4, parked: 2 });
    expect(await asWorker((j) => j.countDueOrLeased())).toBe(7);
    expect((await asWorker((j) => j.dueByOrg(5))).top).toEqual([
      { orgId: 'org_cn_a', due: 2 },
      { orgId: 'org_cn_b', due: 1 },
    ]);
    expect(await asWorker((j) => j.countDueOrLeased({ skipSuspendedOrgs: false }))).toBe(7);
  });
});
