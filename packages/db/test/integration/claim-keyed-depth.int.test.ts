import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, createRepositories, type Database } from '@relay/db';
import { insertWorkflow } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';

// REQ-264 (D-1695, D-1696, E-027): a worker on the keyed claim walks past every due job of a full
// key to reach other work, so 5,000 due jobs behind five full keys must stay inside the REQ-263
// budget, at limit 1 and at the largest limit. 5,000 is the depth that budget was set at (E-012).
// SAD section 2 budget: 10 ms.
const KEYS = 5;
const DUE_PER_KEY = 1_000;
const CLAIM_BUDGET_MS = 10;

let db: TestDatabase;
let pool: pg.Pool;
let wf: string;

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Parent Relationship'?: string;
  readonly 'Index Name'?: string;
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
      await createRepositories(trx).jobs.claimKeyed('w-depth', 20_000, ['concurrency_keys']);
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

async function seed(limit: number): Promise<void> {
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM run_events');
  await db.pool.query('DELETE FROM runs');
  // Per key: `limit` leased jobs (the key is full) and DUE_PER_KEY due jobs older than the one
  // unkeyed job, so the probe walks every saturated job first.
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, trace_id, required_features)
     SELECT 'run_k' || k || '_' || g, w.id, w.definition, 'queued', 'manual', md5(k || ':' || g), '{concurrency_keys}'
       FROM generate_series(1, $1::int) k, generate_series(1, $2::int + $3::int) g, workflows w WHERE w.id = $4`,
    [KEYS, limit, DUE_PER_KEY, wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, lease_owner, lease_expires_at, lease_version, claims,
                       concurrency_key, concurrency_limit)
     SELECT r.id,
            CASE WHEN g <= $2::int THEN 'leased' ELSE 'ready' END,
            now() - interval '1 hour' + g * interval '1 millisecond',
            CASE WHEN g <= $2::int THEN 'w-live' END,
            CASE WHEN g <= $2::int THEN now() + interval '1 hour' END,
            CASE WHEN g <= $2::int THEN 1 ELSE 0 END,
            CASE WHEN g <= $2::int THEN 1 ELSE 0 END,
            'tenant-' || k, $2::int
       FROM runs r, LATERAL (SELECT split_part(substr(r.id, 6), '_', 1)::int AS k,
                                    split_part(r.id, '_', 3)::int AS g) p
      WHERE r.id LIKE 'run_k%' AND $1::int > 0`,
    [KEYS, limit],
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

/** Claims through the repository and commits, as a worker would. */
async function claim(): Promise<string | null> {
  const kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return kdb.transaction().execute(async (trx) => {
    const c = await createRepositories(trx).jobs.claimKeyed('w-depth', 20_000, [
      'concurrency_keys',
    ]);
    return c?.kind === 'claimed' ? c.lease.runId : null;
  });
}

describe('keyed claim behind full keys (REQ-264)', { timeout: 120_000 }, () => {
  it.each([1, 1000])(
    'REQ-264: 5,000 due jobs of five full keys at limit %i cost one map lookup each, inside the claim budget',
    async (limit) => {
      await seed(limit);
      const times: number[] = [];
      let plan: ExplainResult | undefined;
      for (let i = 0; i < 5; i += 1) {
        plan = await explain(await probeSql());
        times.push(plan['Execution Time']);
      }
      if (plan === undefined) throw new Error('no plan');
      const all = nodes(plan.Plan);
      expect(all.filter((n) => n['Node Type'] === 'Seq Scan')).toEqual([]);
      // The key load is read once per probe, not once per walked job.
      for (const scan of all.filter((n) => n['Node Type'] === 'CTE Scan')) {
        expect(scan['Actual Loops'] ?? 0).toBeLessThanOrEqual(1);
      }
      const median = [...times].sort((a, b) => a - b)[2] ?? Infinity;
      expect(median).toBeLessThan(CLAIM_BUDGET_MS);
      expect(await claim()).toBe('run_plain');
    },
  );
});
