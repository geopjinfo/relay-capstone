import { DomainError } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;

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
  uow = createUnitOfWork(createDb(pool), (ex) => createRepositories(ex, DEFAULT_SCOPE));
  wf = await insertWorkflow(db.pool);
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A run created at `at`; a terminal one ran for `ms` from `at`. */
async function run(
  at: string,
  status: string,
  opts: { ms?: number; tokens?: number; trigger?: 'manual' | 'webhook'; workflowId?: string } = {},
): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: opts.workflowId ?? wf });
  const ended = ['succeeded', 'failed', 'cancelled'].includes(status);
  await db.pool.query(
    `UPDATE runs SET created_at = $2::timestamptz, status = $3, trigger_type = $4,
       ai_tokens_used = $5,
       started_at = CASE WHEN $6::int IS NULL THEN NULL ELSE $2::timestamptz END,
       finished_at = CASE WHEN $7 THEN $2::timestamptz + $6::int * interval '1 millisecond' END
     WHERE id = $1`,
    [id, at, status, opts.trigger ?? 'manual', opts.tokens ?? 0, opts.ms ?? null, ended],
  );
  return id;
}

const stats = (
  from: string,
  to: string,
  bucket: 'hour' | 'day' = 'hour',
  on: UnitOfWork<Repositories> = uow,
) => on.transaction(async (r) => ({ ok: true, s: await r.stats.runStats({ from, to, bucket }) }));

function uowOn(p: pg.Pool, workspaceId: string): UnitOfWork<Repositories> {
  return createUnitOfWork(createDb(p), (ex) => createRepositories(ex, { workspaceId }));
}

describe('stats repository', () => {
  it('REQ-238: counts by status and trigger including zero handler runs, with window aggregates', async () => {
    await run('2026-11-10T10:05:00Z', 'succeeded', { ms: 1000, tokens: 10 });
    await run('2026-11-10T10:30:00Z', 'succeeded', { ms: 3000, tokens: 5, trigger: 'webhook' });
    await run('2026-11-10T11:10:00Z', 'failed', { ms: 2000 });
    await run('2026-11-10T11:20:00Z', 'queued');
    // Outside the window on both sides: [10:00, 12:00).
    await run('2026-11-10T09:59:59Z', 'succeeded', { ms: 9 });
    await run('2026-11-10T12:00:00Z', 'succeeded', { ms: 9 });

    const { s } = await stats('2026-11-10T10:00:00Z', '2026-11-10T12:00:00Z');
    expect(s.total).toBe(4);
    expect(s.byStatus).toEqual({
      queued: 1,
      running: 0,
      waiting_approval: 0,
      succeeded: 2,
      failed: 1,
      cancelled: 0,
    });
    expect(s.byTrigger).toEqual({ manual: 3, webhook: 1, on_failure: 0 });
    expect(s.durationP50Ms).toBe(2000);
    expect(s.durationP95Ms).toBe(2900);
    expect(s.aiTokensUsed).toBe(15);
    expect(
      s.series.map((b) => [b.start.toISOString(), b.byStatus.succeeded, b.byStatus.failed]),
    ).toEqual([
      ['2026-11-10T10:00:00.000Z', 2, 0],
      ['2026-11-10T11:00:00.000Z', 0, 1],
    ]);
    const daily = (await stats('2026-11-10T00:00:00Z', '2026-11-11T00:00:00Z', 'day')).s;
    expect(daily.series).toHaveLength(1);
    expect(daily.total).toBe(6);
  });

  it('REQ-581: excludes inherited recovery tokens from usage totals after source purge', async () => {
    const child = await run('2026-11-13T10:00:00Z', 'succeeded', { ms: 1, tokens: 25 });
    await db.pool.query(
      `UPDATE runs SET recovery_of = $2, recovery_inherited_ai_tokens = $3 WHERE id = $1`,
      [child, 'purged_source', 20],
    );

    const { s } = await stats('2026-11-13T00:00:00Z', '2026-11-14T00:00:00Z');
    expect(s.aiTokensUsed).toBe(5);
  });

  it('REQ-581: a child whose inherited tokens exceed its usage adds 0, not a negative', async () => {
    const child = await run('2026-11-15T10:00:00Z', 'succeeded', { ms: 1, tokens: 10 });
    await run('2026-11-15T11:00:00Z', 'succeeded', { ms: 1, tokens: 7 });
    await db.pool.query(
      `UPDATE runs SET recovery_of = $2, recovery_inherited_ai_tokens = $3 WHERE id = $1`,
      [child, 'purged_source', 25],
    );

    const { s } = await stats('2026-11-15T00:00:00Z', '2026-11-16T00:00:00Z');
    expect(s.aiTokensUsed).toBe(7);
  });

  it('REQ-226: an empty window is zeros with null percentiles, not an error', async () => {
    const { s } = await stats('2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z');
    expect(s).toMatchObject({ total: 0, durationP50Ms: null, durationP95Ms: null, series: [] });
  });

  it('REQ-226: the stats transaction is read-only, so nothing after it in the same transaction can write', async () => {
    await expect(
      uow.transaction(async (r) => {
        await r.stats.runStats({
          from: '2026-11-10T00:00:00Z',
          to: '2026-11-11T00:00:00Z',
          bucket: 'hour',
        });
        await insertWorkflowVia(r);
        return { ok: true };
      }),
    ).rejects.toThrow(/read-only/);
  });

  it('REQ-226: runs and pending approvals are counted only in the asking workspace', async () => {
    const runId = await run('2026-11-12T10:00:00Z', 'waiting_approval');
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
       VALUES ($1, 1, 'gate', 'approval', 'waiting')`,
      [runId],
    );
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message)
       VALUES ('apr_stats_1', $1, 'gate', 1, 'm')`,
      [runId],
    );
    const window = ['2026-11-12T00:00:00Z', '2026-11-13T00:00:00Z'] as const;
    const home = (await stats(...window)).s;
    expect(home.total).toBe(1);
    expect(home.byStatus.waiting_approval).toBe(1);
    expect(home.approvalsPending).toBe(1);
    const other = (await stats(...window, 'hour', uowOn(pool, 'ws_other'))).s;
    expect(other).toMatchObject({ total: 0, approvalsPending: 0, series: [] });
  });

  it('REQ-226: buckets start on the UTC hour whatever the session time zone', async () => {
    await run('2026-11-14T10:20:00Z', 'succeeded', { ms: 5 });
    const zoned = createPool(
      {
        connectionString: `${db.url}${db.url.includes('?') ? '&' : '?'}options=-c%20TimeZone%3DAsia%2FKolkata`,
        max: 1,
        applicationName: 'relay-api',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const tz = await zoned.query<{ tz: string }>('SELECT current_setting($1) AS tz', [
        'TimeZone',
      ]);
      expect(tz.rows[0]?.tz).toBe('Asia/Kolkata');
      const { s } = await stats(
        '2026-11-14T00:00:00Z',
        '2026-11-15T00:00:00Z',
        'hour',
        uowOn(zoned, 'ws_default'),
      );
      expect(s.series.map((b) => b.start.toISOString())).toEqual(['2026-11-14T10:00:00.000Z']);
      const daily = await stats(
        '2026-11-14T00:00:00Z',
        '2026-11-15T00:00:00Z',
        'day',
        uowOn(zoned, 'ws_default'),
      );
      expect(daily.s.series.map((b) => b.start.toISOString())).toEqual([
        '2026-11-14T00:00:00.000Z',
      ]);
    } finally {
      await zoned.end();
    }
  });

  it('REQ-226: bounds keep their microseconds', async () => {
    await run('2026-11-16T10:00:00.000500Z', 'succeeded', { ms: 1 });
    expect((await stats('2026-11-16T10:00:00.0004Z', '2026-11-16T11:00:00Z')).s.total).toBe(1);
    expect((await stats('2026-11-16T10:00:00.000600Z', '2026-11-16T11:00:00Z')).s.total).toBe(0);
    expect((await stats('2026-11-16T09:00:00Z', '2026-11-16T10:00:00.0005Z')).s.total).toBe(0);
  });

  it('REQ-226: a malformed bound is invalid_argument before any SQL', async () => {
    await expect(stats('2026-11-10', '2026-11-11T00:00:00Z')).rejects.toThrow(DomainError);
  });
});

const perWorkflow = (
  from: string,
  to: string,
  workflowId?: string,
  on: UnitOfWork<Repositories> = uow,
) =>
  on.transaction(async (r) => ({
    ok: true,
    rows: await r.stats.workflowStats({
      from,
      to,
      ...(workflowId === undefined ? {} : { workflowId }),
    }),
  }));

describe('stats per workflow', () => {
  const window = ['2026-11-20T00:00:00Z', '2026-11-21T00:00:00Z'] as const;
  let a: string;
  let b: string;
  beforeAll(async () => {
    // Ids picked so "C" order is a then b whatever the random wf id is.
    a = await insertWorkflow(db.pool, { id: 'wf_stats_a' });
    b = await insertWorkflow(db.pool, { id: 'wf_stats_b' });
    await run('2026-11-20T08:00:00Z', 'succeeded', { ms: 1000, workflowId: a });
    await run('2026-11-20T09:00:00Z', 'succeeded', { ms: 3000, workflowId: a });
    await run('2026-11-20T10:00:00Z', 'failed', { ms: 2000, workflowId: a });
    await run('2026-11-20T11:30:00Z', 'running', { workflowId: a });
    await run('2026-11-20T07:00:00Z', 'queued', { workflowId: b });
    // Outside the window.
    await run('2026-11-21T00:00:00Z', 'succeeded', { ms: 5, workflowId: b });
  });

  it('REQ-250: one row per workflow with a run in the window, by id, with counts, percentiles and the newest run', async () => {
    const { rows } = await perWorkflow(...window);
    expect(rows.map((r) => r.workflowId)).toEqual([a, b]);
    expect(rows[0]).toEqual({
      workflowId: a,
      total: 4,
      byStatus: {
        queued: 0,
        running: 1,
        waiting_approval: 0,
        succeeded: 2,
        failed: 1,
        cancelled: 0,
      },
      durationP50Ms: 2000,
      durationP95Ms: 2900,
      lastRunAt: new Date('2026-11-20T11:30:00Z'),
    });
    // Nothing has both started and finished: null percentiles, not zero.
    expect(rows[1]).toMatchObject({ total: 1, durationP50Ms: null, durationP95Ms: null });
  });

  it('REQ-250: a workflow filter returns only that workflow, and nothing for one without runs', async () => {
    expect((await perWorkflow(...window, b)).rows.map((r) => r.workflowId)).toEqual([b]);
    expect((await perWorkflow(...window, 'wf_none')).rows).toEqual([]);
  });

  it('REQ-250: another workspace sees none of these workflows', async () => {
    expect((await perWorkflow(...window, undefined, uowOn(pool, 'ws_other'))).rows).toEqual([]);
  });

  it('REQ-250: the per-workflow read is read-only too', async () => {
    await expect(
      uow.transaction(async (r) => {
        await r.stats.workflowStats({ from: window[0], to: window[1] });
        await insertWorkflowVia(r);
        return { ok: true };
      }),
    ).rejects.toThrow(/read-only/);
  });

  it('REQ-250: a malformed bound is invalid_argument before any SQL', async () => {
    await expect(perWorkflow('2026-11-20', window[1])).rejects.toThrow(DomainError);
  });
});

/** Any write through the repositories; the read-only transaction must refuse it. */
async function insertWorkflowVia(r: Repositories): Promise<void> {
  await r.workflows.create({
    id: 'wf_after_stats',
    name: 'x',
    trigger: { type: 'manual' },
    entry: 'n',
    limits: { max_steps: 1, timeout_seconds: 1, max_ai_tokens: 0 },
    nodes: [{ id: 'n', type: 'notify', params: {}, next: null }],
  });
}

describe('AI spend days for the forecast', () => {
  // Its own workspace, so the other suites' rows and this one's never meet.
  const WS = 'ws_spend_days';
  const on = (): UnitOfWork<Repositories> => uowOn(pool, WS);
  const days = (from: string, to: string) =>
    on().transaction(async (r) => ({ ok: true, d: await r.stats.aiSpendDays({ from, to }) }));
  const read = ['2026-11-01T00:00:00Z', '2026-11-03T00:00:00Z'] as const;

  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ($1, 'org_default', 'Spend days')`,
      [WS],
    );
    // 105 workflows, wf_d000 the cheapest at 1 a day up to wf_d104 at 105, each on its own model
    // m_d000..m_d104 on 1 and 2 November. One workflow and one model share the name "same", so the
    // two splits must not mix. wf_d000 has a budget, so it stays past the cut of 100.
    await db.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source, created_at)
       SELECT $1, 'wf_d' || lpad(n::text, 3, '0'), 'run_d' || n || '_' || d, 1, 1, 1, 'n',
              'm_d' || lpad(n::text, 3, '0'), 'm_d' || lpad(n::text, 3, '0'), 1, 1, n + 1,
              'provider', timestamptz '2026-11-01T12:00:00Z' + d * interval '1 day'
       FROM generate_series(0, 104) n, generate_series(0, 1) d
       UNION ALL
       SELECT $1, 'same', 'run_same', 1, 1, 1, 'n', 'm_x', 'm_x', 1, 1, 1000000,
              'provider', timestamptz '2026-11-02T00:00:00Z'
       UNION ALL
       SELECT $1, 'wf_y', 'run_same_m', 1, 1, 1, 'n', 'same', 'same', 1, 1, 2000000,
              'provider', timestamptz '2026-11-02T00:00:00Z'`,
      [WS],
    );
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ($1, 'workflow', 'wf_d000', 1), ($1, 'workflow', 'wf_d001', 1)`,
      [WS],
    );
    // wf_d001's budget belongs to another workspace's row too; only this workspace's counts.
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_other', 'workflow', 'wf_d002', 1)`,
    );
  });

  it('REQ-429: keeps the dearest 100 workflows and models, then every budgeted workflow with its days', async () => {
    const { d } = await days(...read);
    const wf = d.workflows.map((w) => w.workflowId).sort();
    // 107 workflows spent: same, wf_y and wf_d000..104. The dearest 100 are same, wf_y and
    // wf_d007..wf_d104; wf_d000 and wf_d001 come back on their budgets, wf_d002..006 don't.
    expect(wf).toHaveLength(102);
    expect(wf).toContain('wf_d000');
    expect(wf).toContain('wf_d001');
    for (const cut of ['wf_d002', 'wf_d003', 'wf_d006']) expect(wf).not.toContain(cut);
    expect(wf).toContain('wf_d007');
    expect(d.workflows.find((w) => w.workflowId === 'wf_d000')?.days).toEqual([
      { day: '2026-11-01', costMicros: '1' },
      { day: '2026-11-02', costMicros: '1' },
    ]);
    // Models have no budgets, so only the dearest 100 of the 107.
    const models = d.models.map((m) => m.model);
    expect(models).toHaveLength(100);
    expect(models).not.toContain('m_d006');
    expect(models).toContain('m_d007');
  });

  it('REQ-429: the total, workflow and model splits never mix, even when a name is in two', async () => {
    const { d } = await days(...read);
    // Every call on the 1st costs 1..105, and the 2nd adds 3,000,000 from the two "same" calls.
    const perDay = (105 * 106) / 2;
    expect(d.total).toEqual([
      { day: '2026-11-01', costMicros: String(perDay) },
      { day: '2026-11-02', costMicros: String(perDay + 3_000_000) },
    ]);
    expect(d.workflows.find((w) => w.workflowId === 'same')?.days).toEqual([
      { day: '2026-11-02', costMicros: '1000000' },
    ]);
    expect(d.models.find((m) => m.model === 'same')?.days).toEqual([
      { day: '2026-11-02', costMicros: '2000000' },
    ]);
    expect(d.firstDay).toBe('2026-11-01');
  });
});
