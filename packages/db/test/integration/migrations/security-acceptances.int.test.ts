import { expect, it } from 'vitest';
import { createTestDatabase } from '../../../../../test/harness/test-db.js';

it('REQ-602: an accepted risk keeps a reason, a later review date and one live row per warning', async () => {
  const db = await createTestDatabase();
  try {
    let n = 0;
    const accept = (fields: { subject?: string; reason?: string; review?: string | null } = {}) => {
      n += 1;
      return db.pool.query(
        `INSERT INTO security_acceptances (id, workspace_id, code, subject, reason, review_at, accepted_by)
         VALUES ($1, 'ws_default', 'demo_token_accepted', $2, $3, $4::timestamptz, 'usr_x')`,
        [
          `acc_${String(n)}`,
          fields.subject ?? 'platform|||',
          fields.reason ?? 'known',
          fields.review ?? null,
        ],
      );
    };
    await accept();
    // A second live row for the same warning is refused; another subject is a new warning.
    await expect(accept()).rejects.toThrow(/security_acceptances_live/);
    await accept({ subject: 'api_key|key_1||' });

    // Revoked rows stay as history and free the warning for a new acceptance.
    await expect(
      db.pool.query(`UPDATE security_acceptances SET revoked_at = now() WHERE id = 'acc_1'`),
    ).rejects.toThrow(/security_acceptances_revoked_pair/);
    await db.pool.query(
      `UPDATE security_acceptances SET revoked_at = now(), revoked_by = 'usr_x' WHERE id = 'acc_1'`,
    );
    await accept();

    await expect(accept({ subject: 'a', reason: '   ' })).rejects.toThrow(/check constraint/);
    await expect(accept({ subject: 'b', reason: 'x'.repeat(501) })).rejects.toThrow(
      /check constraint/,
    );
    await expect(accept({ subject: '' })).rejects.toThrow(/check constraint/);
    await expect(accept({ subject: 'c', review: '2000-01-01T00:00:00Z' })).rejects.toThrow(
      /security_acceptances_review_later/,
    );
    await accept({ subject: 'd', review: '2999-01-01T00:00:00Z' });
    await expect(
      db.pool.query(
        `INSERT INTO security_acceptances (id, workspace_id, code, subject, reason, accepted_by)
         VALUES ('acc_bad', 'ws_default', 'Not-A-Code', 's', 'r', 'usr_x')`,
      ),
    ).rejects.toThrow(/check constraint/);
    const live = await db.pool.query(
      `SELECT count(*)::int AS n FROM security_acceptances WHERE revoked_at IS NULL`,
    );
    expect(live.rows).toEqual([{ n: 3 }]);
  } finally {
    await db.drop();
  }
});
