import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, createRepositories, type Database } from '@relay/db';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-266 (D-1698, E-028): a worker on the keyed claim walks past every held job of a full
// throttle window to reach other work, while thousands of other windows are open. The map of open
// windows is built once per claim and looked up in place per walked job; a nested map copied its
// inner object per job and took over a second here. The bound guards that regression with room
// for a loaded machine; E-028 has the measured times (22 to 31 ms).
const HELD = 10_000;
const OPEN_WINDOWS = 10_000;
const REGRESSION_BOUND_MS = 150;

let db: TestDatabase;
let pool: pg.Pool;
let wf: string;

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Parent Relationship'?: string;
  readonly 'Index Name'?: string;
  readonly 'Relation Name'?: string;
  readonly 'Actual Loops'?: number;
  readonly Plans?: readonly PlanNode[];
}
interface ExplainResult {
  readonly Plan: PlanNode;
  readonly 'Execution Time': number;
}
const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

class RolledBack extends Error {}

async function probeSql(): Promise<CompiledQuery> {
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
      await createRepositories(trx).jobs.claimKeyed('w-depth', 20_000, [
        'concurrency_keys',
        'throttle_keys',
      ]);
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
  const probe = seen.find((q) => q.sql.includes('SKIP LOCKED'));
  if (probe === undefined) throw new Error('claimKeyed sent no SKIP LOCKED statement');
  return probe;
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

async function seed(activeKeys: number): Promise<void> {
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM run_events');
  await db.pool.query('DELETE FROM runs');
  await db.pool.query('DELETE FROM throttle_buckets');
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id, required_features)
     SELECT 'run_t_' || g, w.id, w.definition, 'queued', 'manual', md5('t' || g), '{throttle_keys}'
       FROM generate_series(1, $2::int) g, workflows w WHERE w.id = $1`,
    [wf, HELD],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, throttle_key, throttle_limit, throttle_period_ms)
     SELECT r.id, 'ready', now() - interval '1 hour' + split_part(r.id, '_', 3)::int * interval '1 millisecond',
            'hot', 10, 3600000
       FROM runs r WHERE r.id LIKE 'run_t_%'`,
  );
  await db.pool.query(
    `INSERT INTO throttle_buckets (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
     SELECT 'ws_default', 'hot', 3600000, s, s + interval '1 hour', 10
       FROM (SELECT date_bin('1 hour', now(), timestamptz '2000-01-01 00:00:00+00') AS s) w`,
  );
  await db.pool.query(
    `INSERT INTO throttle_buckets (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
     SELECT 'ws_default', 'k' || g, 3600000, s, s + interval '1 hour', 1
       FROM (SELECT date_bin('1 hour', now(), timestamptz '2000-01-01 00:00:00+00') AS s) w,
            generate_series(1, $1::int) g`,
    [activeKeys],
  );
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id)
     SELECT 'run_plain', w.id, w.definition, 'queued', 'manual', md5('plain') FROM workflows w WHERE w.id = $1`,
    [wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at) VALUES ('run_plain', 'ready', now() - interval '1 second')`,
  );
  await db.pool.query('VACUUM ANALYZE jobs');
  await db.pool.query('ANALYZE runs');
  await db.pool.query('ANALYZE throttle_buckets');
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 30_000,
      idleInTransactionTimeoutMs: 60_000,
    },
    { onIdleClientError: () => undefined },
  );
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('throttled claim behind a full window (REQ-266)', { timeout: 120_000 }, () => {
  it('REQ-266: 10,000 held jobs of a full window and 10,000 open windows cost one map lookup per walked job', async () => {
    await seed(OPEN_WINDOWS);
    const times: number[] = [];
    let plan: ExplainResult | undefined;
    for (let i = 0; i < 5; i += 1) {
      plan = await explain(await probeSql());
      times.push(plan['Execution Time']);
    }
    if (plan === undefined) throw new Error('no plan');
    const all = nodes(plan.Plan);
    expect(
      all.filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'jobs'),
    ).toEqual([]);
    // The map is built once: its scan of throttle_buckets runs one loop.
    for (const n of all.filter((x) => x['Relation Name'] === 'throttle_buckets'))
      expect(n['Actual Loops']).toBe(1);
    const median = [...times].sort((a, b) => a - b)[2] ?? Infinity;
    expect(median).toBeLessThan(REGRESSION_BOUND_MS);
    const kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    const claimed = await kdb.transaction().execute(async (trx) => {
      const c = await createRepositories(trx).jobs.claimKeyed('w-depth', 20_000, [
        'concurrency_keys',
        'throttle_keys',
      ]);
      return c?.kind === 'claimed' ? c.lease.runId : null;
    });
    expect(claimed).toBe('run_plain');
  });
});
