import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, createRepositories, DEFAULT_SCOPE, type Database } from '@relay/db';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// The SAD section 2 budget: with 10,000 finished runs, the hot queries stay on their indexes
// and the claim executes in under 10 ms (REQ-088, EXPERIMENTS.md E-004). The SQL is captured
// from the real repositories, so a query change is measured here without editing this file.
const FINISHED_RUNS = 10_000;
const STEPS_PER_FINISHED_RUN = 5;
const TRACE_STEPS = 50;
const PENDING_APPROVALS = 20;
const CLAIM_BUDGET_MS = 10;
const SEED_TIMEOUT_MS = 60_000;

let db: TestDatabase;
let pool: pg.Pool;
let wf: string;
const traceRunId = 'run_trace_50_steps';

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Sort Key'?: readonly string[];
  readonly Plans?: readonly PlanNode[];
}
interface ExplainResult {
  readonly Plan: PlanNode;
  readonly 'Execution Time': number;
  readonly 'Planning Time': number;
}
interface Scan {
  readonly node: string;
  readonly relation: string | undefined;
  readonly index: string | undefined;
}

function scans(node: PlanNode): Scan[] {
  const own =
    node['Relation Name'] !== undefined || node['Index Name'] !== undefined
      ? [{ node: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'] }]
      : [];
  return [...own, ...(node.Plans ?? []).flatMap(scans)];
}

// A Bitmap Index Scan names its index but not its table, so the checks go by index name.
function indexNames(found: readonly Scan[]): string[] {
  return found.flatMap((s) => (s.index === undefined ? [] : [s.index]));
}

class RolledBack extends Error {}

/** Runs fn against repositories whose every compiled statement is recorded, then rolls back. */
async function capture(
  fn: (repos: ReturnType<typeof createRepositories>) => Promise<unknown>,
): Promise<CompiledQuery[]> {
  const seen: CompiledQuery[] = [];
  const kdb = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    log: (event) => {
      if (event.level === 'query') seen.push(event.query);
    },
  });
  // The claim commits a lease otherwise, and the fixture would drift between tests.
  await kdb
    .transaction()
    .execute(async (trx) => {
      // Scoped as the api builds them, so the plans include the workspace filter (REQ-210).
      await fn(createRepositories(trx, DEFAULT_SCOPE));
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
  return seen.filter((q) => !/^(begin|commit|rollback)/i.test(q.sql));
}

/** EXPLAIN ANALYZE in a rolled-back transaction, so an UPDATE like the claim changes nothing. */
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

/** Seeds the table sizes the budget names, then refreshes the planner's statistics. */
async function seed(): Promise<void> {
  wf = await insertWorkflow(db.pool);
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       created_at, started_at, finished_at, steps_executed)
     SELECT 'run_done_' || g, w.id, w.definition, 'succeeded', 'manual', md5(g::text),
            now() - g * interval '1 minute', now() - g * interval '1 minute',
            now() - g * interval '1 minute' + interval '5 seconds', $2
       FROM generate_series(1, $1) g, workflows w WHERE w.id = $3`,
    [FINISHED_RUNS, STEPS_PER_FINISHED_RUN, wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, lease_version, claims)
     SELECT id, 'done', created_at, 1, 1 FROM runs WHERE id LIKE 'run_done_%'`,
  );
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, started_at,
                        finished_at, duration_ms)
     SELECT r.id, s, 'n' || s, 'notify', 'succeeded', '{"delivered": true}', r.started_at,
            r.started_at + interval '1 second', 1000
       FROM runs r, generate_series(1, $1) s WHERE r.id LIKE 'run_done_%'`,
    [STEPS_PER_FINISHED_RUN],
  );
  // Decided approvals on a fifth of the finished runs, bound to their second step.
  await db.pool.query(
    `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status, decided_by,
                            decided_at, created_at)
     SELECT 'apr_' || r.id, r.id, 'n2', 2, 'ok?', 'approved', 'ops', r.finished_at, r.started_at
       FROM runs r WHERE r.id LIKE 'run_done_%' AND substr(r.id, 10)::int % 5 = 0`,
  );
  // Live work beside the history: parked runs with pending approvals, due and leased jobs.
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       started_at)
     SELECT 'run_wait_' || g, w.id, w.definition, 'waiting_approval', 'manual', md5('w' || g),
            now() FROM generate_series(1, $2) g, workflows w WHERE w.id = $1`,
    [wf, PENDING_APPROVALS],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, lease_version) SELECT id, 'parked', 1 FROM runs
      WHERE id LIKE 'run_wait_%'`,
  );
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
     SELECT id, 1, 'gate', 'approval', 'waiting' FROM runs WHERE id LIKE 'run_wait_%'`,
  );
  await db.pool.query(
    `INSERT INTO approvals (id, run_id, node_id, step_seq, message)
     SELECT 'apr_' || id, id, 'gate', 1, 'ok?' FROM runs WHERE id LIKE 'run_wait_%'`,
  );
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id)
     SELECT 'run_q_' || g, w.id, w.definition, 'queued', 'manual', md5('q' || g)
       FROM generate_series(1, 50) g, workflows w WHERE w.id = $1`,
    [wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at)
     SELECT id, 'ready', now() - interval '1 second' FROM runs WHERE id LIKE 'run_q_%'`,
  );
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       started_at)
     SELECT 'run_l_' || g, w.id, w.definition, 'running', 'manual', md5('l' || g), now()
       FROM generate_series(1, 5) g, workflows w WHERE w.id = $1`,
    [wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, lease_owner, lease_expires_at, lease_version, claims)
     SELECT id, 'leased', 'w-other', now() + interval '20 seconds', 1, 1 FROM runs
      WHERE id LIKE 'run_l_%'`,
  );
  // The trace-read target: one finished run with 50 steps.
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       started_at, finished_at, steps_executed)
     SELECT $1, w.id, w.definition, 'succeeded', 'manual', md5($1), now(), now(), $2
       FROM workflows w WHERE w.id = $3`,
    [traceRunId, TRACE_STEPS, wf],
  );
  await db.pool.query(`INSERT INTO jobs (run_id, state) VALUES ($1, 'done')`, [traceRunId]);
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, resolved_input, output,
                        finished_at, duration_ms)
     SELECT $1, s, 'n' || s, 'condition', 'succeeded', '{"left": "1"}', '{"result": true}',
            now(), 1 FROM generate_series(1, $2) s`,
    [traceRunId, TRACE_STEPS],
  );
  await db.pool.query('ANALYZE');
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
  await seed();
}, SEED_TIMEOUT_MS);
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('query plans at 10,000 finished runs', () => {
  it('REQ-088: the claim reads jobs through both partial indexes, never a sequential scan, and executes in under 10 ms', async () => {
    const queries = await capture(async (repos) => {
      await repos.jobs.claimNext('w-plans', 20_000);
    });
    const claim = queries.find((q) => q.sql.includes('SKIP LOCKED'));
    if (claim === undefined) throw new Error('claimNext sent no SKIP LOCKED statement');

    const plan = await explain(claim);
    const found = scans(plan.Plan);
    expect(found.filter((s) => s.node === 'Seq Scan')).toEqual([]);
    // The ready probe still reads in index order. Only the leased probe may sort by expiry.
    const sorts = (n: PlanNode): (readonly string[] | undefined)[] => [
      ...(n['Node Type'] === 'Sort' ? [n['Sort Key']] : []),
      ...(n.Plans ?? []).flatMap(sorts),
    ];
    for (const keys of sorts(plan.Plan)) {
      expect(keys).toEqual([expect.stringMatching(/(?:^|\.)lease_expires_at$/)]);
    }
    // The ready probe and the expired-lease probe each need their partial index (SAD 7).
    expect(indexNames(found)).toEqual(
      expect.arrayContaining(['jobs_ready_run_at_idx', 'jobs_leased_run_at_idx']),
    );
    expect(plan['Execution Time']).toBeLessThan(CLAIM_BUDGET_MS);
  });

  it('REQ-088: the trace read of a 50-step run reads runs and steps through their keys', async () => {
    const queries = await capture(async (repos) => {
      const run = await repos.runs.load(traceRunId);
      const steps = await repos.steps.listForRun(traceRunId);
      expect(run?.status).toBe('succeeded');
      expect(steps).toHaveLength(TRACE_STEPS);
    });
    expect(queries).toHaveLength(2);

    const plans = await Promise.all(queries.map(explain));
    const found = plans.flatMap((p) => scans(p.Plan));
    expect(found.filter((s) => s.node === 'Seq Scan')).toEqual([]);
    const names = indexNames(found);
    expect(names).toContain('steps_run_seq_key');
    // Both are unique on the run id; runs_id_workspace_key is the tenancy key (REQ-210).
    expect(names.some((n) => n === 'runs_pkey' || n === 'runs_id_workspace_key')).toBe(true);
  });

  it('REQ-088: the pending-approvals list reads approvals through its partial index', async () => {
    const queries = await capture(async (repos) => {
      const pending = await repos.approvals.list('pending');
      expect(pending).toHaveLength(PENDING_APPROVALS);
    });
    expect(queries).toHaveLength(1);

    const [query] = queries;
    if (query === undefined) throw new Error('list sent no statement');
    const found = scans((await explain(query)).Plan);
    expect(found.filter((s) => s.node === 'Seq Scan')).toEqual([]);
    expect(indexNames(found)).toEqual(expect.arrayContaining(['approvals_pending_idx']));
  });
});
