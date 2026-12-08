import { expect, it } from 'vitest';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

it('REQ-488: reminder intervals stay in range and each gate notice is stored once', async () => {
  const db = await createTestDatabase();
  try {
    const wf = await insertWorkflow(db.pool);
    let version = 0;
    const policy = (remind: number | null) => {
      version += 1;
      return db.pool.query(
        `INSERT INTO approval_policies (workspace_id, workflow_id, node_id, version, required_approvals,
           created_by, remind_every_seconds)
         VALUES ('ws_default', $1, 'gate', $2, 1, 'usr_x', $3)`,
        [wf, version, remind],
      );
    };
    await policy(300);
    await policy(null);
    await policy(2_592_000);
    for (const bad of [299, 2_592_001]) {
      await expect(policy(bad)).rejects.toThrow(/check constraint/);
    }

    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
       VALUES ($1, 1, 'gate', 'approval', 'waiting', 'ws_default')`,
      [runId],
    );
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
       VALUES ('apr_notice', $1, 'gate', 1, 'm', 'ws_default')`,
      [runId],
    );
    const notice = (kind: string, number: number) =>
      db.pool.query(
        `INSERT INTO approval_notices (approval_id, workspace_id, kind, number)
         VALUES ('apr_notice', 'ws_default', $1, $2)`,
        [kind, number],
      );
    await notice('reminder', 1);
    await notice('reminder', 20);
    await notice('escalated', 1);
    await expect(notice('reminder', 1)).rejects.toThrow(/duplicate key/);
    for (const [kind, number] of [
      ['reminder', 0],
      ['reminder', 21],
      ['escalated', 2],
      ['nagged', 1],
    ] as const) {
      await expect(notice(kind, number)).rejects.toThrow(/check constraint/);
    }
    // Purging the approval takes its notices with it.
    await db.pool.query(`DELETE FROM approvals WHERE id = 'apr_notice'`);
    const left = await db.pool.query(`SELECT count(*)::int AS n FROM approval_notices`);
    expect(left.rows).toEqual([{ n: 0 }]);
  } finally {
    await db.drop();
  }
});
