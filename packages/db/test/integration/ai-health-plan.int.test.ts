import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAiHealthRepository,
  createPool,
  DEFAULT_SCOPE,
  type AiHealthRead,
  type Database,
} from '@relay/db';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-376: the health window reads the newest 1,000 runs (AI_HEALTH_RUN_CAP in @relay/contract,
// which db doesn't depend on) and the runs scan stops at cap + 1 under both plans: a quiet
// workflow reads only its window through a workflow-led index, a busy one walks an index in
// window order. With 0212 the planner picks between two indexes for each (D-2926), so the
// tests pin the set of indexes that bound the read, not one of them.
const QUIET_INDEXES = ['runs_workflow_created_idx', 'runs_workflow_created_id_idx'];
const ORDERED_INDEXES = ['runs_created_id_idx', 'runs_workflow_created_id_idx'];
const RUN_CAP = 1_000;
const BUSY_RUNS = 20_000;
const OTHER_WORKFLOWS = 10;
const RUNS_PER_OTHER = 1_000;
const QUIET_RUNS = 40;
const QUIET_OLD_RUNS = 200;
const DAYS = 7;
const SEED_TIMEOUT_MS = 120_000;

let db: TestDatabase;
let pool: pg.Pool;
let busy: string;
let quiet: string;

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Sort Key'?: readonly string[];
  readonly 'Actual Rows'?: number;
  readonly 'Actual Loops'?: number;
  readonly Plans?: readonly PlanNode[];
}
interface ExplainResult {
  readonly Plan: PlanNode;
}
const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

class RolledBack extends Error {}

/** Runs the real read, scoped as the api builds it, and returns its window statement. */
async function windowRead(
  workflowId: string,
): Promise<{ read: AiHealthRead; query: CompiledQuery }> {
  const seen: CompiledQuery[] = [];
  const kdb = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    log: (event) => {
      if (event.level === 'query') seen.push(event.query);
    },
  });
  let read: AiHealthRead | undefined;
  await kdb
    .transaction()
    .execute(async (trx) => {
      read = await createAiHealthRepository(trx, DEFAULT_SCOPE).read(workflowId, DAYS, [], RUN_CAP);
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
  const query = seen.find((q) => q.sql.includes('row_number()'));
  if (read === undefined || query === undefined) throw new Error('the read sent no window query');
  return { read, query };
}

/** EXPLAIN ANALYZE with the given planner switches off, in a rolled-back transaction. */
async function explain(query: CompiledQuery, off: readonly string[] = []): Promise<ExplainResult> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    for (const setting of off) await client.query(`SET LOCAL ${setting} = off`);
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

/** Inserts `count` finished runs of a workflow, one every `everySeconds` back from `ageSeconds`. */
async function insertRuns(
  workflowId: string,
  prefix: string,
  count: number,
  everySeconds: number,
  ageSeconds = 0,
): Promise<void> {
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       created_at, started_at, finished_at)
     SELECT $2 || g, w.id, w.definition, 'succeeded', 'manual', md5($2 || g),
            now() - ($4 + g * $3) * interval '1 second', now() - ($4 + g * $3) * interval '1 second',
            now() - ($4 + g * $3) * interval '1 second' + interval '2 seconds'
       FROM generate_series(1, $5::int) g, workflows w WHERE w.id = $1`,
    [workflowId, prefix, everySeconds, ageSeconds, count],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  busy = await insertWorkflow(db.pool);
  quiet = await insertWorkflow(db.pool);
  // Busy: a run every 15 seconds, so all 20,000 fall inside the window.
  await insertRuns(busy, 'run_busy_', BUSY_RUNS, 15);
  for (let i = 0; i < OTHER_WORKFLOWS; i++)
    await insertRuns(await insertWorkflow(db.pool), `run_o${String(i)}_`, RUNS_PER_OTHER, 300);
  // Quiet: a few runs in the window and older ones the window must leave out.
  await insertRuns(quiet, 'run_quiet_', QUIET_RUNS, 3_600);
  await insertRuns(quiet, 'run_qold_', QUIET_OLD_RUNS, 3_600, (DAYS + 1) * 86_400);
  // One ended ai step per run, so the steps join reads real rows.
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, started_at,
                        finished_at, duration_ms)
     SELECT r.id, 1, 'classify', 'ai', 'succeeded', '{"label": "a"}', r.started_at,
            r.started_at + interval '1 second', 1000
       FROM runs r`,
  );
  await db.pool.query('ANALYZE');
}, SEED_TIMEOUT_MS);
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const runScans = (plan: ExplainResult): PlanNode[] =>
  nodes(plan.Plan).filter(
    (n) => n['Relation Name'] === 'runs' || n['Index Name']?.startsWith('runs_'),
  );

describe('AI step health window plan (REQ-376)', () => {
  it('REQ-376: a quiet workflow reads its window through one workflow-led runs index and no older run', async () => {
    const { read, query } = await windowRead(quiet);
    expect(read).toMatchObject({ runsRead: QUIET_RUNS, capped: false });
    expect(read.steps).toHaveLength(QUIET_RUNS);

    // A Bitmap Index Scan on the old index plus a sort of 40 rows, or an Index Scan on 0212's:
    // either way the index bounds the read to the window, so the older runs are never fetched.
    const scans = runScans(await explain(query));
    const used = scans.map((n) => n['Index Name']).filter(Boolean);
    expect(used).toHaveLength(1);
    expect(QUIET_INDEXES).toContain(used[0]);
    expect(scans.map((n) => n['Node Type'])).not.toContain('Seq Scan');
    for (const n of scans) expect(n['Actual Rows']).toBe(QUIET_RUNS);
  });

  it('REQ-376: a busy workflow walks a runs index in window order and stops at cap + 1 runs with no sort', async () => {
    const { read, query } = await windowRead(busy);
    expect(read).toMatchObject({ runsRead: RUN_CAP, capped: true });
    expect(read.steps).toHaveLength(RUN_CAP);

    // With no bitmap, sequential or incremental-sort plan left, the walk is an Index Scan on one
    // of the two indexes that give (created_at DESC, id DESC); which one shifts with ANALYZE.
    const plan = await explain(query, [
      'enable_seqscan',
      'enable_bitmapscan',
      'enable_incremental_sort',
    ]);
    const scans = runScans(plan);
    expect(scans.map((n) => n['Node Type'])).toEqual(['Index Scan']);
    expect(ORDERED_INDEXES).toContain(scans[0]?.['Index Name']);
    // The index gives the window's order, so nothing sorts runs by time, and the walk ends at
    // the LIMIT: cap + 1 rows of this workflow, read once.
    const timeSorts = nodes(plan.Plan).filter((n) =>
      n['Sort Key']?.some((k) => k.includes('created_at')),
    );
    expect(timeSorts).toEqual([]);
    expect(scans[0]?.['Actual Loops']).toBe(1);
    expect(scans[0]?.['Actual Rows']).toBe(RUN_CAP + 1);
  });
});
