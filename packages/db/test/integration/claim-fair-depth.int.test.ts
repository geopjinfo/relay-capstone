import { Kysely, PostgresDialect, sql, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createPool,
  createRepositories,
  type ClaimFilter,
  type Database,
  type JobRepository,
} from '@relay/db';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-742: the fair claim stays inside claimNext's 10 ms budget (SAD section 2) with one org's
// deep backlog and a few light orgs, and never scans jobs: org_ids walks the ready org index.
const DUE_JOBS = 10_000;
const LIGHT_ORGS = 20;
const CLAIM_BUDGET_MS = 10;

let db: TestDatabase;
let pool: pg.Pool;

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Function Name'?: string;
  readonly 'Actual Loops'?: number;
  readonly Plans?: readonly PlanNode[];
}
interface ExplainResult {
  readonly Plan: PlanNode;
  readonly 'Execution Time': number;
}
const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

class RolledBack extends Error {}

async function claimSql(
  claim: (jobs: JobRepository) => Promise<unknown> = (jobs) =>
    jobs.claimFair('w-depth', 20_000, null),
): Promise<CompiledQuery> {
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
      // As the worker claims: across workspaces (REQ-714).
      await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
      await claim(createRepositories(trx).jobs);
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
  const sent = seen.find((q) => q.sql.includes('SKIP LOCKED'));
  if (sent === undefined) throw new Error('the claim sent no SKIP LOCKED statement');
  return sent;
}

async function explain(query: CompiledQuery, acrossWorkspaces = false): Promise<ExplainResult> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // The plan cap's function answers only for a claim across workspaces, as the worker's are.
    if (acrossWorkspaces) await client.query(`SELECT set_config('relay.workspace_id', '*', true)`);
    const res = await client.query<{ 'QUERY PLAN': readonly ExplainResult[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`,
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
  const wf = await insertWorkflow(db.pool);
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id)
     SELECT 'run_due_' || g, w.id, w.definition, 'queued', 'manual', md5(g::text)
       FROM workflows w, generate_series(1, $2::int) g WHERE w.id = $1`,
    [wf, DUE_JOBS],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at)
     SELECT 'run_due_' || g, 'ready', now() - interval '1 minute' + g * interval '1 ms'
       FROM generate_series(1, $1::int) g`,
    [DUE_JOBS],
  );
  for (let n = 0; n < LIGHT_ORGS; n++) {
    const i = String(n);
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [`org_l${i}`]);
    await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [
      `ws_l${i}`,
      `org_l${i}`,
    ]);
    const lwf = await insertWorkflow(db.pool, { workspaceId: `ws_l${i}` });
    await db.pool.query(
      `WITH r AS (
         INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                           workspace_id)
         SELECT 'run_l' || $2, w.id, w.definition, 'queued', 'manual', 't', $3 FROM workflows w
          WHERE w.id = $1 RETURNING id)
       INSERT INTO jobs (run_id, state, workspace_id) SELECT id, 'ready', $3 FROM r`,
      [lwf, i, `ws_l${i}`],
    );
  }
  await db.pool.query('ANALYZE jobs');
}, 60_000);
afterAll(async () => {
  await pool.end();
  await db.drop();
});

it('REQ-742: the fair claim stays within the claim budget and never scans jobs', async () => {
  const query = await claimSql();
  await explain(query);
  const runs = [await explain(query), await explain(query), await explain(query)];
  const best = Math.min(...runs.map((p) => p['Execution Time']));
  const seq = runs
    .flatMap((p) => nodes(p.Plan))
    .filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'jobs');
  expect(seq).toEqual([]);
  expect(best).toBeLessThan(CLAIM_BUDGET_MS);
});

// REQ-780 part two (D-2265): suspending the deep-backlog org (org_default) costs the fair claim
// nothing, as it drops the org before its probe.
const MULTI: ClaimFilter = { skipSuspendedOrgs: true };

it('REQ-780: with the deep-backlog org suspended the fair claim stays within budget and never scans jobs', async () => {
  await db.pool.query(
    `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ('org_default', 'x', 'usr_op')`,
  );
  try {
    const query = await claimSql((jobs) => jobs.claimFair('w-depth', 20_000, null, [], MULTI));
    await explain(query);
    const runs = [await explain(query), await explain(query), await explain(query)];
    const best = Math.min(...runs.map((p) => p['Execution Time']));
    const seq = runs
      .flatMap((p) => nodes(p.Plan))
      .filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'jobs');
    expect(seq).toEqual([]);
    expect(best).toBeLessThan(CLAIM_BUDGET_MS);
    // claimNext walks past the suspended org's 10,000 due jobs in the index, each dropped by the
    // org filter before the run lookup: slower than the fair claim, still inside the budget.
    const next = await claimSql((jobs) => jobs.claimNext('w-depth', 20_000, [], MULTI));
    await explain(next);
    const walked = [await explain(next), await explain(next), await explain(next)];
    expect(Math.min(...walked.map((p) => p['Execution Time']))).toBeLessThan(CLAIM_BUDGET_MS);
  } finally {
    await db.pool.query(`DELETE FROM org_suspensions WHERE org_id = 'org_default'`);
  }
});

// REQ-744 (D-2024): with plan caps, the claim reads every org's cap once and joins it to the
// candidate orgs. With many orgs due, each with a plan row, it still stays within budget. The
// once is checked in the plan, not by timing it against the uncapped claim: on a shared runner
// the difference is noise of a few ms either way (E-039).
const CAPPED_ORGS = 200;

it('REQ-744: with plan caps and 200 due orgs on plans the fair claim stays within budget, reading the caps once', async () => {
  await db.pool.query(
    `INSERT INTO organizations (id, name) SELECT 'org_c' || g, 'org_c' || g FROM generate_series(1, $1::int) g`,
    [CAPPED_ORGS],
  );
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name)
     SELECT 'ws_c' || g, 'org_c' || g, 'ws_c' || g FROM generate_series(1, $1::int) g`,
    [CAPPED_ORGS],
  );
  const wfIds: string[] = [];
  for (let g = 1; g <= CAPPED_ORGS; g++) {
    wfIds.push(await insertWorkflow(db.pool, { workspaceId: `ws_c${String(g)}` }));
  }
  await db.pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                         workspace_id)
       SELECT 'run_c' || w.workspace_id, w.id, w.definition, 'queued', 'manual', 't', w.workspace_id
         FROM workflows w WHERE w.id = ANY($1::text[])
       RETURNING id, workspace_id)
     INSERT INTO jobs (run_id, state, workspace_id) SELECT id, 'ready', workspace_id FROM r`,
    [wfIds],
  );
  // Every org gets a cap, org_default's plan included; the finally puts it back.
  const saved = await db.pool.query<{ org_id: string; limits: unknown }>(
    'SELECT org_id, limits FROM org_plans',
  );
  await db.pool.query(
    `INSERT INTO org_plans (org_id, plan_key, limits)
     SELECT id, 'free', '{"running_jobs": 2}' FROM organizations
     ON CONFLICT (org_id) DO UPDATE SET limits = EXCLUDED.limits`,
  );
  await db.pool.query('ANALYZE jobs');
  try {
    const query = await claimSql((jobs) =>
      jobs.claimFair('w-depth', 20_000, null, [], MULTI, true),
    );
    expect(query.sql).toMatch(/relay_org_running_caps/);
    await explain(query, true);
    const runs = [
      await explain(query, true),
      await explain(query, true),
      await explain(query, true),
    ];
    const seq = runs
      .flatMap((p) => nodes(p.Plan))
      .filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'jobs');
    expect(seq).toEqual([]);
    const best = Math.min(...runs.map((p) => p['Execution Time']));
    expect(best).toBeLessThan(CLAIM_BUDGET_MS);
    // One call of the caps function per claim, not one per candidate org.
    for (const plan of runs) {
      const calls = nodes(plan.Plan).filter((n) => n['Function Name'] === 'relay_org_running_caps');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.['Actual Loops']).toBe(1);
    }
  } finally {
    await db.pool.query(`DELETE FROM jobs WHERE run_id LIKE 'run_c%'`);
    await db.pool.query(`DELETE FROM runs WHERE id LIKE 'run_c%'`);
    await db.pool.query(`DELETE FROM org_plans WHERE org_id <> ALL ($1::text[])`, [
      saved.rows.map((r) => r.org_id),
    ]);
    for (const r of saved.rows) {
      await db.pool.query('UPDATE org_plans SET limits = $2 WHERE org_id = $1', [
        r.org_id,
        r.limits,
      ]);
    }
    // One statement: a workflow and its published version reference each other (0015).
    await db.pool.query(
      `WITH v AS (DELETE FROM workflow_versions WHERE workspace_id LIKE 'ws\\_c%')
       DELETE FROM workflows WHERE workspace_id LIKE 'ws\\_c%'`,
    );
    // Each workspace got a default project from its insert trigger (0046).
    await db.pool.query(`DELETE FROM projects WHERE workspace_id LIKE 'ws\\_c%'`);
    await db.pool.query(`DELETE FROM workspaces WHERE id LIKE 'ws\\_c%'`);
    await db.pool.query(`DELETE FROM organizations WHERE id LIKE 'org\\_c%'`);
  }
});

// A depth test added below must measure against the same orgs as the ones above it.
it('REQ-744: the capped depth test leaves none of its orgs, workspaces or workflows behind', async () => {
  const left = await db.pool.query<Record<string, number>>(
    `SELECT (SELECT count(*) FROM organizations WHERE id LIKE 'org\\_c%')::int AS orgs,
            (SELECT count(*) FROM org_claim_marks WHERE org_id LIKE 'org\\_c%')::int AS marks,
            (SELECT count(*) FROM workspaces WHERE id LIKE 'ws\\_c%')::int AS workspaces,
            (SELECT count(*) FROM projects WHERE workspace_id LIKE 'ws\\_c%')::int AS projects,
            (SELECT count(*) FROM workflows WHERE workspace_id LIKE 'ws\\_c%')::int AS workflows,
            (SELECT count(*) FROM workflow_versions
              WHERE workspace_id LIKE 'ws\\_c%')::int AS versions`,
  );
  expect(left.rows[0]).toEqual({
    orgs: 0,
    marks: 0,
    workspaces: 0,
    projects: 0,
    workflows: 0,
    versions: 0,
  });
});
