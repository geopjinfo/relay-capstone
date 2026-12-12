import { DomainError } from '@relay/engine';
import type { CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRunRepository,
  RUN_PAGE_MAX,
  toRunPageKey,
  type RunPage,
  type RunPageKey,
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

/** A run whose created_at is exactly `createdAt` (Postgres text, microseconds allowed). */
async function runAt(workflowId: string, createdAt: string): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId });
  await db.pool.query('UPDATE runs SET created_at = $2::timestamptz WHERE id = $1', [
    id,
    createdAt,
  ]);
  return id;
}

/** Every page in order, following `next` until it is null. */
async function walk(workflowId: string | undefined, limit: number): Promise<RunPage[]> {
  const pages: RunPage[] = [];
  let after: RunPageKey | undefined;
  for (let i = 0; i < 100; i += 1) {
    const page = await runs.listPage({
      limit,
      ...(workflowId === undefined ? {} : { workflowId }),
      ...(after === undefined ? {} : { after }),
    });
    pages.push(page);
    if (page.next === null) return pages;
    after = page.next;
  }
  throw new Error('pagination did not end');
}

async function expectedOrder(workflowId: string): Promise<string[]> {
  const res = await db.pool.query<{ id: string }>(
    'SELECT id FROM runs WHERE workflow_id = $1 ORDER BY created_at DESC, id DESC',
    [workflowId],
  );
  return res.rows.map((r) => r.id);
}

// The two indexes led by workflow_id; with 0212 the planner may take either (D-2926, D-2946).
const WORKFLOW_INDEXES = ['runs_workflow_created_idx', 'runs_workflow_created_id_idx'];

interface PlanNode {
  readonly 'Node Type': string;
  readonly 'Relation Name'?: string;
  readonly 'Index Name'?: string;
  readonly 'Actual Rows'?: number;
  readonly 'Actual Loops'?: number;
  readonly 'Rows Removed by Filter'?: number;
  readonly Plans?: readonly PlanNode[];
}
const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];

describe('run list', () => {
  it('REQ-077: pages newest first by (created_at, id), every run once, next null on the last page', async () => {
    const wf = await insertWorkflow(db.pool);
    // Three runs share one timestamp, so only the id breaks the tie.
    for (const at of [
      '2026-11-01T10:00:00Z',
      '2026-11-01T11:00:00Z',
      '2026-11-01T11:00:00Z',
      '2026-11-01T11:00:00Z',
      '2026-11-01T12:00:00Z',
    ])
      await runAt(wf, at);
    const pages = await walk(wf, 2);
    expect(pages.map((p) => p.runs.length)).toEqual([2, 2, 1]);
    expect(pages.flatMap((p) => p.runs.map((r) => r.id))).toEqual(await expectedOrder(wf));
    expect(pages.at(-1)?.next).toBeNull();
  });

  it('REQ-077: a page that ends exactly on the last run says there is no next page', async () => {
    const wf = await insertWorkflow(db.pool);
    await runAt(wf, '2026-11-02T10:00:00Z');
    await runAt(wf, '2026-11-02T11:00:00Z');
    const page = await runs.listPage({ workflowId: wf, limit: 2 });
    expect(page.runs).toHaveLength(2);
    expect(page.next).toBeNull();
    expect(
      await runs.listPage({
        workflowId: wf,
        limit: 2,
        after: { createdAt: '2026-11-02T10:00:00.000000Z', id: page.runs[1]?.id ?? '' },
      }),
    ).toEqual({ runs: [], next: null });
  });

  it('D-170: runs in the same millisecond page apart by microsecond, none skipped', async () => {
    const wf = await insertWorkflow(db.pool);
    const later = await runAt(wf, '2026-11-03T10:00:00.123789Z');
    const earlier = await runAt(wf, '2026-11-03T10:00:00.123456Z');
    const first = await runs.listPage({ workflowId: wf, limit: 1 });
    expect(first.runs.map((r) => r.id)).toEqual([later]);
    expect(first.next).toEqual({ createdAt: '2026-11-03T10:00:00.123789Z', id: later });
    const second = await runs.listPage({
      workflowId: wf,
      limit: 1,
      ...(first.next === null ? {} : { after: first.next }),
    });
    expect(second.runs.map((r) => r.id)).toEqual([earlier]);
  });

  it('REQ-077: a run created while a client pages is neither skipped nor repeated', async () => {
    const wf = await insertWorkflow(db.pool);
    const before: string[] = [];
    for (let h = 10; h < 15; h += 1) before.push(await runAt(wf, `2026-11-04T${String(h)}:00:00Z`));
    const first = await runs.listPage({ workflowId: wf, limit: 2 });
    // Created now, so newer than every run above: it belongs before the cursor.
    const fresh = await insertQueuedRun(db.pool, { workflowId: wf });
    const rest: string[] = [];
    let after = first.next;
    while (after !== null) {
      const page = await runs.listPage({ workflowId: wf, limit: 2, after });
      rest.push(...page.runs.map((r) => r.id));
      after = page.next;
    }
    const seen = [...first.runs.map((r) => r.id), ...rest];
    expect(seen).not.toContain(fresh);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...before].sort());
    expect((await runs.listPage({ workflowId: wf, limit: 1 })).runs[0]?.id).toBe(fresh);
  });

  it('REQ-044: the workflowId filter returns only that workflow, rows carry summary fields only', async () => {
    const mine = await insertWorkflow(db.pool);
    const other = await insertWorkflow(db.pool);
    const id = await runAt(mine, '2026-11-05T10:00:00Z');
    await runAt(other, '2026-11-05T11:00:00Z');
    await db.pool.query(
      `UPDATE runs SET status = 'failed', finished_at = '2026-11-05T10:00:05Z', started_at = '2026-11-05T10:00:01Z',
         error = '{"code":"max_steps_exceeded","message":"step cap 5 reached","node_id":"done"}' WHERE id = $1`,
      [id],
    );
    const page = await runs.listPage({ workflowId: mine, limit: RUN_PAGE_MAX });
    expect(page).toEqual({
      runs: [
        {
          id,
          workflowId: mine,
          workflowName: 'Test workflow',
          status: 'failed',
          triggerType: 'manual',
          error: { code: 'max_steps_exceeded', message: 'step cap 5 reached', node_id: 'done' },
          createdAt: new Date('2026-11-05T10:00:00Z'),
          startedAt: new Date('2026-11-05T10:00:01Z'),
          finishedAt: new Date('2026-11-05T10:00:05Z'),
        },
      ],
      next: null,
    });
    expect((await runs.listPage({ workflowId: 'wf_none', limit: 5 })).runs).toEqual([]);
  });

  it('REQ-077: the unfiltered list covers every workflow, newest first', async () => {
    const res = await db.pool.query<{ id: string }>(
      'SELECT id FROM runs ORDER BY created_at DESC, id DESC',
    );
    const pages = await walk(undefined, 7);
    expect(pages.flatMap((p) => p.runs.map((r) => r.id))).toEqual(res.rows.map((r) => r.id));
  });

  it('REQ-077: a limit outside 1 to 200 or a malformed key is invalid_argument, not a SQL error', async () => {
    for (const limit of [0, -1, RUN_PAGE_MAX + 1, 1.5, Number.NaN])
      await expect(runs.listPage({ limit })).rejects.toMatchObject({
        name: 'DomainError',
        code: 'invalid_argument',
      });
    for (const createdAt of ['yesterday', '0000-01-01T00:00:00.000000Z'])
      await expect(
        runs.listPage({ limit: 1, after: { createdAt, id: 'run_x' } }),
      ).rejects.toBeInstanceOf(DomainError);
  });

  it('REQ-077: toRunPageKey accepts only the key format the list emits', () => {
    const id = 'run_0b7f6f5e-6f1c-4b8e-9a51-3c1f0f3f9d2a';
    expect(toRunPageKey('2026-11-03T10:00:00.123789Z', id)).toEqual({
      createdAt: '2026-11-03T10:00:00.123789Z',
      id,
    });
    for (const [at, runId] of [
      ['2026-11-03T10:00:00.123Z', id],
      ['2026-02-30T10:00:00.000000Z', id],
      ['2026-11-03T24:00:00.000000Z', id],
      ['2026-11-03 10:00:00.000000Z', id],
      ["2026-11-03T10:00:00.000000Z'; --", id],
      ['0000-01-01T00:00:00.000000Z', id],
      ['2026-11-03T10:00:00.000000Z', 'wf_1'],
      ['2026-11-03T10:00:00.000000Z', 'run_'],
      ['2026-11-03T10:00:00.000000Z', `run_${'a'.repeat(65)}`],
    ] as const)
      expect(toRunPageKey(at, runId)).toBeNull();
  });

  it('D-171, REQ-077: with seq and bitmap scans off, the unfiltered page reads runs_created_id_idx with no sort and a filtered page 2 reads only its workflow through a workflow-led index', async () => {
    const workflowId = await insertWorkflow(db.pool);
    for (let i = 0; i < 12; i += 1)
      await runAt(workflowId, `2026-11-04T10:00:${String(i).padStart(2, '0')}.000000Z`);
    const after = (await runs.listPage({ workflowId, limit: 5 })).next;
    if (after === null) throw new Error('the first page of 12 runs had no next page');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      // A few hundred rows is too small for the planner to prefer an index on its own.
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      const plan = async (text: string, params: unknown[]) =>
        (await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${text}`, params)).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n');
      const unfiltered = await plan(
        `SELECT id FROM runs WHERE (created_at, id) < ($1::timestamptz, $2)
         ORDER BY created_at DESC, id DESC LIMIT 51`,
        ['2026-11-05T10:00:00.000000Z', 'run_x'],
      );
      expect(unfiltered).toContain('runs_created_id_idx');
      expect(unfiltered).not.toMatch(/\bSort\b/);
      // Either workflow-led index serves the filter and which one shifts with ANALYZE (D-2926),
      // so the test pins the bound instead: the plan of listPage's own SQL, for a page of 2 of
      // the workflow's 7 older runs, reads the 3 rows its LIMIT asks for and stops (D-2953).
      const seen: CompiledQuery[] = [];
      const logged = createRunRepository(
        createDb(pool, {
          log: (event) => {
            if (event.level === 'query') seen.push(event.query);
          },
        }),
      );
      expect((await logged.listPage({ workflowId, limit: 2, after })).runs).toHaveLength(2);
      const page = seen[0];
      if (page === undefined) throw new Error('listPage ran no query');
      const filtered = await client.query<{ 'QUERY PLAN': readonly { Plan: PlanNode }[] }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${page.sql}`,
        [...page.parameters],
      );
      const root = filtered.rows[0]?.['QUERY PLAN'][0]?.Plan;
      if (root === undefined) throw new Error('EXPLAIN returned no plan');
      expect(nodes(root).map((n) => n['Node Type'])).not.toContain('Sort');
      const scans = nodes(root).filter((n) => n['Relation Name'] === 'runs');
      expect(scans.map((n) => n['Node Type'])).not.toContain('Seq Scan');
      expect(scans).toHaveLength(1);
      const scan = scans[0];
      expect(WORKFLOW_INDEXES).toContain(scan?.['Index Name']);
      // Rows read, not returned: a row the index cond lets through and a filter drops was read too.
      const read =
        ((scan?.['Actual Rows'] ?? 0) + (scan?.['Rows Removed by Filter'] ?? 0)) *
        (scan?.['Actual Loops'] ?? 0);
      expect(read).toBe(3);
      const limitNode = nodes(root).find((n) => n['Node Type'] === 'Limit');
      expect(limitNode?.['Actual Rows']).toBe(3);
      expect(nodes(limitNode ?? root)).toContain(scan);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
