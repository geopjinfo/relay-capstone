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
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** A run created at `at`; a terminal one ran for `ms` from `at`. */
async function run(
  at: string,
  status: string,
  opts: { ms?: number; tokens?: number; trigger?: 'manual' | 'webhook' } = {},
): Promise<string> {
  const id = await insertQueuedRun(db.pool, { workflowId: wf });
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

const stats = (from: string, to: string, bucket: 'hour' | 'day' = 'hour') =>
  uow.transaction(async (r) => ({ ok: true, s: await r.stats.runStats({ from, to, bucket }) }));

describe('stats repository', () => {
  it('REQ-226: counts by status and trigger, duration percentiles, tokens and an hourly series for the window', async () => {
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
    expect(s.byTrigger).toEqual({ manual: 3, webhook: 1 });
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

  it('REQ-226: a malformed bound is invalid_argument before any SQL', async () => {
    await expect(stats('2026-11-10', '2026-11-11T00:00:00Z')).rejects.toThrow(DomainError);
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
