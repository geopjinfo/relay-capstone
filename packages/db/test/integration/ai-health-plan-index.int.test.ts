import { Kysely, PostgresDialect, sql, type CompiledQuery } from 'kysely';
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
// which db doesn't depend on). A mid-size workflow, too many window runs for a cheap sort and too
// few for the time-ordered walk, used to plan a bitmap scan plus a full sort (D-2910).
const RUN_CAP = 1_000;
const MID_RUNS = 3_000;
const BUSY_RUNS = 20_000;
const OTHER_WORKFLOWS = 10;
const RUNS_PER_OTHER = 1_000;
const DAYS = 7;
const NEW_INDEX = 'runs_workflow_created_id_idx';
const SEED_TIMEOUT_MS = 120_000;

let db: TestDatabase;
let pool: pg.Pool;
let mid: string;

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

/** Runs `body` in a transaction that is always rolled back. */
async function kdbTransaction(body: (trx: Kysely<Database>) => Promise<void>): Promise<void> {
  const kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  await kdb
    .transaction()
    .execute(async (trx) => {
      await body(trx);
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
}

/** EXPLAIN ANALYZE under the planner's own choice, in a rolled-back transaction. */
async function explain(query: CompiledQuery): Promise<ExplainResult> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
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

/** Inserts `count` finished runs of a workflow, one every `everySeconds` back from now. */
async function insertRuns(
  workflowId: string,
  prefix: string,
  count: number,
  everySeconds: number,
): Promise<void> {
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id,
                       created_at, started_at, finished_at)
     SELECT $2 || g, w.id, w.definition, 'succeeded', 'manual', md5($2 || g),
            now() - (g * $3) * interval '1 second', now() - (g * $3) * interval '1 second',
            now() - (g * $3) * interval '1 second' + interval '2 seconds'
       FROM generate_series(1, $4::int) g, workflows w WHERE w.id = $1`,
    [workflowId, prefix, everySeconds, count],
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
  // The same 33,000 runs as the plan test of D-2910: a busy workflow, ten others and one of
  // middle size whose 3,000 runs, one every two minutes, all fall inside the window.
  await insertRuns(await insertWorkflow(db.pool), 'run_busy_', BUSY_RUNS, 15);
  for (let i = 0; i < OTHER_WORKFLOWS; i++)
    await insertRuns(await insertWorkflow(db.pool), `run_o${String(i)}_`, RUNS_PER_OTHER, 300);
  mid = await insertWorkflow(db.pool);
  await insertRuns(mid, 'run_mid_', MID_RUNS, 120);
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

describe('AI step health window plan for a mid-size workflow (REQ-376)', () => {
  it(`REQ-376: a mid-size workflow walks ${NEW_INDEX} in window order and stops at cap + 1 runs`, async () => {
    const { read, query } = await windowRead(mid);
    expect(read).toMatchObject({ runsRead: RUN_CAP, capped: true });
    expect(read.steps).toHaveLength(RUN_CAP);

    // No planner switches: the index has to win on cost, as it must in production.
    const plan = await explain(query);
    const scans = nodes(plan.Plan).filter(
      (n) => n['Relation Name'] === 'runs' || n['Index Name']?.startsWith('runs_'),
    );
    expect(scans.map((n) => [n['Node Type'], n['Index Name']])).toEqual([
      ['Index Scan', NEW_INDEX],
    ]);
    // The index gives (created_at DESC, id DESC) within the workflow, so nothing sorts runs by
    // time and the walk ends at the LIMIT: cap + 1 rows, read once.
    const timeSorts = nodes(plan.Plan).filter((n) =>
      n['Sort Key']?.some((k) => k.includes('created_at')),
    );
    expect(timeSorts).toEqual([]);
    expect(scans[0]?.['Actual Loops']).toBe(1);
    expect(scans[0]?.['Actual Rows']).toBe(RUN_CAP + 1);
  });

  it('REQ-376: the window still starts exactly days before the transaction clock', async () => {
    const edge = await insertWorkflow(db.pool);
    // Inserted in the read's own transaction, so now() is the same instant for both statements.
    await kdbTransaction(async (trx) => {
      await sql`INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type,
                                  created_at, finished_at)
                SELECT v.id, w.id, w.definition, 'succeeded', 'manual', v.at, v.at
                  FROM workflows w,
                       (VALUES ('run_edge_in', now() - make_interval(days => ${DAYS})),
                               ('run_edge_out', now() - make_interval(days => ${DAYS})
                                                - interval '1 microsecond')) v(id, at)
                 WHERE w.id = ${edge}`.execute(trx);
      const read = await createAiHealthRepository(trx, DEFAULT_SCOPE).read(edge, DAYS, [], RUN_CAP);
      const { rows } = await sql<{ now: Date }>`SELECT now() AS now`.execute(trx);
      expect(read).toMatchObject({ runsRead: 1, capped: false });
      expect(read.since.getTime()).toBe((rows[0]?.now.getTime() ?? NaN) - DAYS * 86_400_000);
    });
  });
});
