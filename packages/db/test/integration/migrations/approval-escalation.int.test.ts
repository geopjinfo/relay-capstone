import { expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

it('REQ-488: policy rows keep escalation paired, after named approvers and before expiry', async () => {
  const db = await createTestDatabase();
  try {
    const wf = await insertWorkflow(db.pool);
    let version = 0;
    const insert = (
      approvers: string[],
      escalate: number | null,
      users: string[],
      expires: number | null,
    ) => {
      version += 1;
      return db.pool.query(
        `INSERT INTO approval_policies (workspace_id, workflow_id, node_id, version, required_approvals,
           approver_user_ids, created_by, expires_after_seconds, escalate_after_seconds, escalation_user_ids)
         VALUES ('ws_default', $1, 'gate', $2, 1, $3, 'usr_x', $4, $5, $6)`,
        [wf, version, approvers, expires, escalate, users],
      );
    };
    await insert(['usr_a'], 600, ['usr_b'], 3600);
    await insert(['usr_a'], null, [], null);
    for (const bad of [
      () => insert(['usr_a'], 600, [], null),
      () => insert(['usr_a'], null, ['usr_b'], null),
      () => insert([], 600, ['usr_b'], null),
      () => insert(['usr_a'], 600, ['usr_b'], 600),
      () => insert(['usr_a'], 59, ['usr_b'], null),
      () => insert(['usr_a'], 600, ['usr_b', 'usr_b'], null),
    ]) {
      await expect(bad()).rejects.toThrow(/check constraint/);
    }
    const rows = await db.pool.query(
      `SELECT escalate_after_seconds, escalation_user_ids FROM approval_policies
       WHERE workflow_id = $1 ORDER BY version`,
      [wf],
    );
    expect(rows.rows).toEqual([
      { escalate_after_seconds: 600, escalation_user_ids: ['usr_b'] },
      { escalate_after_seconds: null, escalation_user_ids: [] },
    ]);
  } finally {
    await db.drop();
  }
});
