import { DomainError } from '@relay/engine';
import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  APPROVAL_LIST_LIMIT,
  createDb,
  createPool,
  createRepositories,
  DEFAULT_SCOPE,
  toApprovalPageKey,
  toWorkflowPageKey,
  type ApprovalStatus,
  type Database,
  type PageKey,
  type Repositories,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let repos: Repositories;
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
  // Scoped as the api builds them (REQ-210).
  repos = createRepositories(createDb(pool), DEFAULT_SCOPE);
  wf = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

let n = 0;
/** An approval on its own run's gate step, created at `at`. */
async function approval(status: ApprovalStatus, at: string): Promise<string> {
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  const id = `apr_page_${String((n += 1))}`;
  const decided = status === 'approved' || status === 'rejected';
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, finished_at)
     VALUES ($1, 1, 'gate', 'approval', 'succeeded', now())`,
    [runId],
  );
  await db.pool.query(
    `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status, decided_by, decided_at, created_at)
     VALUES ($1, $2, 'gate', 1, 'ok?', $3, $4, $5, $6::timestamptz)`,
    [id, runId, status, decided ? 'demo-approver' : null, decided ? at : null, at],
  );
  return id;
}

async function walkApprovals(status: ApprovalStatus | undefined, limit: number): Promise<string[]> {
  const out: string[] = [];
  let after: PageKey | undefined;
  for (let i = 0; i < 500; i += 1) {
    const page = await repos.approvals.listPage({
      limit,
      ...(status === undefined ? {} : { status }),
      ...(after === undefined ? {} : { after }),
    });
    out.push(...page.approvals.map((a) => a.id));
    if (page.next === null) return out;
    after = page.next;
  }
  throw new Error('pagination did not end');
}

describe('approval and workflow pages', () => {
  it('REQ-225: approvals page in the v1 order, pending oldest first and the rest newest first', async () => {
    const p1 = await approval('pending', '2026-11-01T10:00:00Z');
    const a1 = await approval('approved', '2026-11-01T11:00:00Z');
    const p2 = await approval('pending', '2026-11-01T12:00:00Z');
    const r1 = await approval('rejected', '2026-11-01T13:00:00Z');
    // Same microsecond: the id breaks the tie, so neither is skipped or repeated.
    const p3 = await approval('pending', '2026-11-01T14:00:00.000001Z');
    const p4 = await approval('pending', '2026-11-01T14:00:00.000001Z');

    const pending = await walkApprovals('pending', 1);
    expect(pending).toEqual([p1, p2, ...[p3, p4].sort()]);
    expect(pending).toEqual((await repos.approvals.list('pending')).map((a) => a.id));
    // Limit 1 puts a page boundary between the tied pair in both directions.
    for (const limit of [1, 2])
      expect(await walkApprovals(undefined, limit)).toEqual(
        (await repos.approvals.list()).map((a) => a.id),
      );
    expect(await walkApprovals('approved', 1)).toEqual([a1]);
    expect(await walkApprovals('rejected', 5)).toEqual([r1]);
    const first = await repos.approvals.listPage({ status: 'pending', limit: 2 });
    expect(first.approvals[0]).toMatchObject({ id: p1, workflowId: wf, status: 'pending' });
  });

  it('REQ-225: past the 200-row cap, the pages still reach every pending approval', async () => {
    const before = (await walkApprovals('pending', 200)).length;
    const base = Date.parse('2026-11-02T00:00:00Z');
    for (let i = 0; i < APPROVAL_LIST_LIMIT + 5 - before; i += 1)
      await approval('pending', new Date(base + i * 1000).toISOString());
    expect(await repos.approvals.list('pending')).toHaveLength(APPROVAL_LIST_LIMIT);
    const all = await walkApprovals('pending', 200);
    expect(all).toHaveLength(APPROVAL_LIST_LIMIT + 5);
    expect(new Set(all).size).toBe(all.length);
  });

  it('REQ-225: workflows page newest first with the id ascending on a tie, the order list uses', async () => {
    for (let i = 0; i < 3; i += 1) await insertWorkflow(db.pool);
    // A tie on created_at between two workflows.
    await db.pool.query(
      `UPDATE workflows SET created_at = '2026-11-03T10:00:00.000001Z'
       WHERE id IN (SELECT id FROM workflows ORDER BY id LIMIT 2)`,
    );
    const out: string[] = [];
    let after: PageKey | undefined;
    for (let i = 0; i < 50; i += 1) {
      const page = await repos.workflows.listPage({
        limit: 1,
        ...(after === undefined ? {} : { after }),
      });
      out.push(...page.workflows.map((w) => w.id));
      if (page.next === null) break;
      after = page.next;
    }
    expect(out).toEqual((await repos.workflows.list()).map((w) => w.id));
  });

  it('REQ-225: a limit outside 1 to 200 or a malformed key is invalid_argument, not a SQL error', async () => {
    const key = { createdAt: '2026-11-01T10:00:00.000000Z', id: 'x' };
    await expect(repos.approvals.listPage({ limit: 0 })).rejects.toThrow(DomainError);
    await expect(repos.approvals.listPage({ limit: 201 })).rejects.toThrow(DomainError);
    await expect(repos.approvals.listPage({ limit: 5, after: key })).rejects.toThrow(DomainError);
    await expect(repos.workflows.listPage({ limit: 201 })).rejects.toThrow(DomainError);
    await expect(
      repos.workflows.listPage({ limit: 5, after: { ...key, id: 'w'.repeat(513) } }),
    ).rejects.toThrow(DomainError);
    expect(toApprovalPageKey(key.createdAt, 'apr_1')).toEqual({ ...key, id: 'apr_1' });
    expect(toApprovalPageKey('2026-02-30T10:00:00.000000Z', 'apr_1')).toBeNull();
    expect(toApprovalPageKey(key.createdAt, "apr_1' or 1=1")).toBeNull();
    expect(toWorkflowPageKey(key.createdAt, 'any id')).not.toBeNull();
    expect(toWorkflowPageKey('2026-11-01T10:00:00.000Z', 'wf')).toBeNull();
  });

  it('REQ-225: with seq scans off, a pending page reads the pending index and a history page the new one', async () => {
    const sqlOf = async (status?: ApprovalStatus): Promise<CompiledQuery> => {
      const seen: CompiledQuery[] = [];
      const kdb = new Kysely<Database>({
        dialect: new PostgresDialect({ pool }),
        log: (event) => {
          if (event.level === 'query') seen.push(event.query);
        },
      });
      await createRepositories(kdb, DEFAULT_SCOPE).approvals.listPage({
        limit: 50,
        after: { createdAt: '2026-11-05T10:00:00.000000Z', id: 'apr_x' },
        ...(status === undefined ? {} : { status }),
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
      const plan = async (status?: ApprovalStatus) => {
        const q = await sqlOf(status);
        const res = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${q.sql}`, [
          ...q.parameters,
        ]);
        return res.rows.map((r) => r['QUERY PLAN']).join('\n');
      };
      expect(await plan('pending')).toContain('approvals_pending_idx');
      const history = await plan();
      expect(history).toContain('approvals_created_id_idx');
      expect(history).not.toMatch(/\bSort\b/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
