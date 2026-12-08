import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApprovalRepository,
  createDb,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type ApprovalRepository,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
  const wf = await insertWorkflow(db.pool);
  for (const [i, status] of (['approved', 'rejected', 'pending'] as const).entries()) {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
       VALUES ($1, 1, 'gate', 'approval', 'waiting')`,
      [runId],
    );
    const decided = status !== 'pending';
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status, decided_by, decided_at)
       VALUES ($1, $2, 'gate', 1, 'm', $3, $4, $5)`,
      [
        `apr_dlog_${String(i)}`,
        runId,
        status,
        decided ? 'demo-approver' : null,
        decided ? new Date(Date.UTC(2026, 2, 1 + i)) : null,
      ],
    );
  }
});
afterAll(async () => {
  await db.drop();
});

function inScope<T>(
  fn: (approvals: ApprovalRepository) => Promise<T>,
  workspaceId = DEFAULT_SCOPE.workspaceId,
): Promise<T> {
  const uow = createUnitOfWork(createDb(db.pool), (ex) => ({
    approvals: createApprovalRepository(ex, { workspaceId }),
  }));
  return uow
    .transaction(async ({ approvals }) => ({ ok: true, value: await fn(approvals) }))
    .then((r) => r.value);
}

describe('approval decisions log (REQ-371)', () => {
  it('REQ-371: lists only decided rows of its own workspace, with the decision time as the page key', async () => {
    const page = await inScope((a) => a.listDecisions({}, 1));
    expect(page.decisions.map((d) => d.id)).toEqual(['apr_dlog_1']);
    expect(page.next).toEqual({ createdAt: '2026-03-02T00:00:00.000000Z', id: 'apr_dlog_1' });
    const rest = await inScope((a) => a.listDecisions({}, 5, page.next ?? undefined));
    expect(rest.decisions.map((d) => d.id)).toEqual(['apr_dlog_0']);
    expect(rest.next).toBeNull();
    expect((await inScope((a) => a.listDecisions({}, 5), 'ws_other')).decisions).toEqual([]);
  });

  it('REQ-371: the decided-approvals index serves the newest-first read', async () => {
    const client = await db.pool.connect();
    let text: string;
    try {
      await client.query('SET enable_seqscan = off');
      const plan = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM approvals
          WHERE workspace_id = 'ws_default' AND status IN ('approved', 'rejected')
          ORDER BY decided_at DESC, id DESC LIMIT 51`,
      );
      text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    } finally {
      client.release(true);
    }
    expect(text).toContain('approvals_decided_idx');
  });
});
