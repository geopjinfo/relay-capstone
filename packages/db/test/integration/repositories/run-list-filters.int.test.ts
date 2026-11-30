import { DomainError } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import {
  createDb,
  createPool,
  createRepositories,
  DEFAULT_SCOPE,
  type Database,
  createRunRepository,
  RUN_PAGE_MAX,
  type RunPageKey,
  type RunPageQuery,
  type RunRepository,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let runs: RunRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  runs = createRunRepository(createDb(pool));
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

interface Shape {
  readonly at: string;
  readonly status?: string;
  readonly trigger?: 'manual' | 'webhook';
  readonly errorCode?: string;
}

/** A run of `workflowId` with the given created_at, status, trigger and error code. */
async function run(workflowId: string, shape: Shape): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId });
  await db.pool.query(
    `UPDATE runs SET created_at = $2::timestamptz, status = $3, trigger_type = $4,
       error = CASE WHEN $5::text IS NULL THEN NULL
                    ELSE jsonb_build_object('code', $5::text, 'message', 'x') END,
       finished_at = CASE WHEN $3 IN ('succeeded', 'failed', 'cancelled')
                          THEN $2::timestamptz + interval '1 second' END
     WHERE id = $1`,
    [id, shape.at, shape.status ?? 'queued', shape.trigger ?? 'manual', shape.errorCode ?? null],
  );
  return id;
}

/** Every id the filtered list returns, following `next` with a small page. */
async function ids(query: Omit<RunPageQuery, 'limit' | 'after'>, limit = 2): Promise<string[]> {
  const out: string[] = [];
  let after: RunPageKey | undefined;
  for (let i = 0; i < 100; i += 1) {
    const page = await runs.listPage({
      ...query,
      limit,
      ...(after === undefined ? {} : { after }),
    });
    out.push(...page.runs.map((r) => r.id));
    if (page.next === null) return out;
    after = page.next;
  }
  throw new Error('pagination did not end');
}

describe('run list filters', () => {
  it('REQ-225: status, trigger, error code and time range each narrow the list, and they combine with AND', async () => {
    const wf = await insertWorkflow(db.pool);
    const a = await run(wf, { at: '2026-11-01T10:00:00Z', status: 'succeeded' });
    const b = await run(wf, {
      at: '2026-11-02T10:00:00Z',
      status: 'failed',
      trigger: 'webhook',
      errorCode: 'max_steps_exceeded',
    });
    const c = await run(wf, {
      at: '2026-11-03T10:00:00Z',
      status: 'cancelled',
      errorCode: 'approval_rejected',
    });
    const d = await run(wf, {
      at: '2026-11-04T10:00:00Z',
      status: 'failed',
      errorCode: 'max_steps_exceeded',
    });
    const e = await run(wf, { at: '2026-11-05T10:00:00Z', trigger: 'webhook' });

    expect(await ids({ workflowId: wf })).toEqual([e, d, c, b, a]);
    expect(await ids({ workflowId: wf, statuses: ['failed', 'cancelled'] })).toEqual([d, c, b]);
    expect(await ids({ workflowId: wf, triggerType: 'webhook' })).toEqual([e, b]);
    expect(await ids({ workflowId: wf, errorCode: 'max_steps_exceeded' })).toEqual([d, b]);
    // From is inclusive, to exclusive, so adjacent windows never count a run twice.
    expect(
      await ids({
        workflowId: wf,
        createdFrom: '2026-11-02T10:00:00Z',
        createdTo: '2026-11-04T10:00:00Z',
      }),
    ).toEqual([c, b]);
    expect(
      await ids({
        workflowId: wf,
        statuses: ['failed'],
        triggerType: 'webhook',
        errorCode: 'max_steps_exceeded',
      }),
    ).toEqual([b]);
    expect(await ids({ workflowId: wf, errorCode: 'nope' })).toEqual([]);
  });

  it('REQ-225: idPrefix matches the start of run_id literally, so _ is not a wildcard', async () => {
    const wf = await insertWorkflow(db.pool);
    const id = await run(wf, { at: '2026-11-06T10:00:00Z' });
    // Ids that differ only where a LIKE pattern would see `_` as any one character.
    const copy = (newId: string) =>
      db.pool.query(
        `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, input)
         SELECT $1, workflow_id, definition_snapshot, trigger_type, input FROM runs WHERE id = $2`,
        [newId, id],
      );
    await copy('run_q_1');
    await copy('run_qX1');
    expect(await ids({ workflowId: wf, idPrefix: 'run_q_' })).toEqual(['run_q_1']);
    expect(await ids({ workflowId: wf, idPrefix: 'run_q' })).toHaveLength(2);
    expect(await ids({ workflowId: wf, idPrefix: id.slice(0, 12) })).toEqual([id]);
    expect(await ids({ idPrefix: id })).toEqual([id]);
  });

  it('REQ-225: a bad filter is invalid_argument, not a SQL error', async () => {
    for (const bad of [
      { statuses: [] },
      { idPrefix: 'run%' },
      { idPrefix: '' },
      { idPrefix: 'a'.repeat(65) },
      { createdFrom: 'nope' },
      { createdTo: '2026-11-01T10:00:00' },
      { createdFrom: '0000-01-01T00:00:00Z' },
      { createdFrom: '2026-11-01T10:00:00.1234567Z' },
    ] satisfies Omit<RunPageQuery, 'limit'>[])
      await expect(runs.listPage({ limit: RUN_PAGE_MAX, ...bad })).rejects.toThrow(DomainError);
  });

  it('REQ-225: with seq and bitmap scans off, the SQL listPage builds reads the index for each filter', async () => {
    // The plans come from the repository's own SQL, scoped as the api builds it (REQ-210), so a
    // change to a filter's shape that loses its index fails here.
    const sqlOf = async (filter: Omit<RunPageQuery, 'limit'>): Promise<CompiledQuery> => {
      const seen: CompiledQuery[] = [];
      const kdb = new Kysely<Database>({
        dialect: new PostgresDialect({ pool }),
        log: (event) => {
          if (event.level === 'query') seen.push(event.query);
        },
      });
      await createRepositories(kdb, DEFAULT_SCOPE).runs.listPage({
        limit: 50,
        after: { createdAt: '2026-11-05T10:00:00.000000Z', id: 'run_x' },
        ...filter,
      });
      const q = seen[0];
      if (q === undefined) throw new Error('listPage ran no query');
      return q;
    };
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      const plan = async (filter: Omit<RunPageQuery, 'limit'>) => {
        const q = await sqlOf(filter);
        const res = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.sql}`, [
          ...q.parameters,
        ]);
        return res.rows.map((r) => r['QUERY PLAN']).join('\n');
      };
      const byStatus = await plan({ statuses: ['failed'] });
      expect(byStatus).toContain('runs_status_created_id_idx');
      expect(byStatus).not.toMatch(/\bSort\b/);
      const byError = await plan({ errorCode: 'max_steps_exceeded' });
      expect(byError).toContain('runs_error_code_created_id_idx');
      expect(byError).not.toMatch(/\bSort\b/);
      const byTime = await plan({
        createdFrom: '2026-11-01T00:00:00Z',
        createdTo: '2026-11-02T00:00:00Z',
      });
      expect(byTime).toContain('runs_created_id_idx');
      expect(byTime).not.toMatch(/\bSort\b/);
      expect(await plan({ idPrefix: 'run_ab' })).toContain('runs_id_prefix_idx');
      // Several statuses can't come out of one index range in created_at order; the planner
      // picks the status index plus a sort or the time index plus a filter, never a table scan.
      expect(await plan({ statuses: ['failed', 'cancelled'] })).not.toContain('Seq Scan');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('REQ-225: a lookup by run id still reads the primary key, not the prefix index', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const res = await client.query<{ 'QUERY PLAN': string }>(
        'EXPLAIN SELECT * FROM runs WHERE id = $1',
        ['run_x'],
      );
      const text = res.rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(text).not.toContain('runs_id_prefix_idx');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
