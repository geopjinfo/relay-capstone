import { expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

it('REQ-591: one open review per workflow, decided by someone else, with its decision columns set together', async () => {
  const db = await createTestDatabase();
  try {
    const wf = await insertWorkflow(db.pool);
    const sha = 'a'.repeat(64);
    let n = 0;
    const ask = (hash = sha) => {
      n += 1;
      return db.pool.query(
        `INSERT INTO workflow_reviews (id, workspace_id, workflow_id, definition_sha256, requested_by)
         VALUES ($1, 'ws_default', $2, $3, 'usr_a')`,
        [`rev_${String(n)}`, wf, hash],
      );
    };
    await ask();
    await expect(ask()).rejects.toThrow(/workflow_reviews_open/);
    await expect(ask('XYZ')).rejects.toThrow(/check constraint/);

    const decide = (status: string, by: string | null, at: string | null) =>
      db.pool.query(
        `UPDATE workflow_reviews SET status = $1, decided_by = $2, decided_at = $3::timestamptz
         WHERE id = 'rev_1'`,
        [status, by, at],
      );
    await expect(decide('approved', 'usr_a', 'now')).rejects.toThrow(
      /workflow_reviews_other_reviewer/,
    );
    await expect(decide('approved', null, null)).rejects.toThrow(/workflow_reviews_decided_pair/);
    await expect(decide('requested', 'usr_b', 'now')).rejects.toThrow(
      /workflow_reviews_decided_pair/,
    );
    await expect(decide('merged', 'usr_b', 'now')).rejects.toThrow(/check constraint/);
    await decide('approved', 'usr_b', 'now');
    // Decided, so a new request on the workflow is allowed and the approval stays as history.
    await ask();
    const rows = await db.pool.query(
      `SELECT id, status FROM workflow_reviews WHERE workflow_id = $1 ORDER BY id`,
      [wf],
    );
    expect(rows.rows).toEqual([
      { id: 'rev_1', status: 'approved' },
      { id: 'rev_4', status: 'requested' },
    ]);
  } finally {
    await db.drop();
  }
});

it('REQ-591: a comment belongs to a review of its own workspace and keeps its size limits', async () => {
  const db = await createTestDatabase();
  try {
    const wf = await insertWorkflow(db.pool);
    await db.pool.query(
      `INSERT INTO workflow_reviews (id, workspace_id, workflow_id, definition_sha256, requested_by)
       VALUES ('rev_c', 'ws_default', $1, repeat('a', 64), 'usr_a')`,
      [wf],
    );
    const add = (id: string, ws: string, node: string | null, body: string) =>
      db.pool.query(
        `INSERT INTO workflow_review_comments (id, workspace_id, review_id, node_id, author, body)
         VALUES ($1, $2, 'rev_c', $3, 'usr_b', $4)`,
        [id, ws, node, body],
      );
    await add('rvc_1', 'ws_default', null, 'ok');
    await add('rvc_2', 'ws_default', 'classify', 'on a node');
    // The composite key keeps a comment in the review's workspace.
    await expect(add('rvc_3', 'ws_other', null, 'x')).rejects.toThrow(/foreign key/);
    await expect(add('rvc_4', 'ws_default', null, '')).rejects.toThrow(/check constraint/);
    await expect(add('rvc_5', 'ws_default', '', 'x')).rejects.toThrow(/check constraint/);
    await expect(add('rvc_6', 'ws_default', null, 'x'.repeat(2001))).rejects.toThrow(
      /check constraint/,
    );
    await expect(add('bad', 'ws_default', null, 'x')).rejects.toThrow(/check constraint/);
    const rows = await db.pool.query(
      `SELECT id FROM workflow_review_comments WHERE review_id = 'rev_c' ORDER BY id`,
    );
    expect(rows.rows).toEqual([{ id: 'rvc_1' }, { id: 'rvc_2' }]);
  } finally {
    await db.drop();
  }
});
