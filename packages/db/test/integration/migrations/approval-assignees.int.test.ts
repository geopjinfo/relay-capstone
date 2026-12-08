import { expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

it('REQ-488: an assignee path is a plain lookup path with a fallback that can reach the count', async () => {
  const db = await createTestDatabase();
  try {
    const wf = await insertWorkflow(db.pool);
    let version = 0;
    const insert = (
      required: number,
      approvers: string[],
      path: string | null,
      escalation: { after: number; users: string[] } | null = null,
      expires: number | null = null,
    ) => {
      version += 1;
      return db.pool.query(
        `INSERT INTO approval_policies (workspace_id, workflow_id, node_id, version, required_approvals,
           approver_user_ids, created_by, assignee_input_path, escalate_after_seconds, escalation_user_ids,
           expires_after_seconds)
         VALUES ('ws_default', $1, 'gate', $2, $3, $4, 'usr_x', $5, $6, $7, $8)`,
        [
          wf,
          version,
          required,
          approvers,
          path,
          escalation?.after ?? null,
          escalation?.users ?? [],
          expires,
        ],
      );
    };
    await insert(2, ['usr_a'], 'manager.email', null, 3600);
    await insert(1, [], 'items.0.owner', { after: 600, users: ['usr_b'] });
    await insert(1, [], null);
    for (const [bad, constraint] of [
      [() => insert(3, ['usr_a'], 'manager', null, 3600), 'approval_policies_required_reachable'],
      [() => insert(2, ['usr_a'], null), 'approval_policies_required_reachable'],
      [() => insert(1, [], 'manager', null, 3600), 'approval_policies_assignee_fallback'],
      [() => insert(2, ['usr_a'], 'manager'), 'approval_policies_assignee_count_ends'],
      [() => insert(1, ['usr_a'], 'manager[0]'), 'approval_policies_assignee_input_path_check'],
      [
        () => insert(1, ['usr_a'], 'a.b.c.d.e.f.g.h.i'),
        'approval_policies_assignee_input_path_check',
      ],
      [() => insert(1, ['usr_a'], ''), 'approval_policies_assignee_input_path_check'],
      [
        () => insert(1, [], null, { after: 600, users: ['usr_b'] }),
        'approval_policies_escalation_named',
      ],
    ] as const) {
      await expect(bad()).rejects.toMatchObject({ constraint });
    }
    const rows = await db.pool.query(
      `SELECT required_approvals, assignee_input_path FROM approval_policies
       WHERE workflow_id = $1 ORDER BY version`,
      [wf],
    );
    expect(rows.rows).toEqual([
      { required_approvals: 2, assignee_input_path: 'manager.email' },
      { required_approvals: 1, assignee_input_path: 'items.0.owner' },
      { required_approvals: 1, assignee_input_path: null },
    ]);
  } finally {
    await db.drop();
  }
});
