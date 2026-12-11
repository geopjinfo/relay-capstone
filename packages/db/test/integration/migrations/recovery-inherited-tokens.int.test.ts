import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS_DIR } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const ADD_COLUMN = '0202_recovery_inherited_tokens';
const BACKFILL = '0203_recovery_inherited_tokens_backfill';
const before = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .findIndex((f) => f.startsWith(ADD_COLUMN));

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ empty: true });
});
afterAll(async () => {
  await db.drop();
});

async function seedRun(
  id: string,
  workflowId: string,
  workspaceId: string,
  tokens: number,
  recoveryOf: string | null,
): Promise<void> {
  await db.pool.query(
    `INSERT INTO runs (id, workspace_id, workflow_id, definition_snapshot, trigger_type,
       ai_tokens_used, recovery_of)
     SELECT $1, $3, w.id, w.definition, 'manual', $4, $5 FROM workflows w WHERE w.id = $2`,
    [id, workflowId, workspaceId, tokens, recoveryOf],
  );
}

const inherited = async () =>
  (
    await db.pool.query<{ id: string; recovery_inherited_ai_tokens: number }>(
      `SELECT id, recovery_inherited_ai_tokens FROM runs ORDER BY id`,
    )
  ).rows;

describe('recovery inherited tokens migrations on an existing database', () => {
  it('REQ-581: the add column backfills nothing; the next migration fills children whose source remains', async () => {
    expect(before).toBeGreaterThan(0);
    await migrate({ databaseUrl: db.url, count: before });
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
    );
    const wf = await insertWorkflow(db.pool);
    const otherWf = await insertWorkflow(db.pool, { workspaceId: 'ws_other' });
    await seedRun('run_a_source', wf, 'ws_default', 40, null);
    await seedRun('run_b_child', wf, 'ws_default', 55, 'run_a_source');
    await seedRun('run_c_orphan', wf, 'ws_default', 30, 'run_purged');
    // The same source id from another workspace must not match.
    await seedRun('run_d_other_ws', otherWf, 'ws_other', 12, 'run_a_source');

    // The ALTER alone, so nothing scans runs while it holds ACCESS EXCLUSIVE (#250).
    expect(await migrate({ databaseUrl: db.url, count: 1 })).toEqual([ADD_COLUMN]);
    expect((await inherited()).map((r) => r.recovery_inherited_ai_tokens)).toEqual([0, 0, 0, 0]);

    expect(await migrate({ databaseUrl: db.url })).toContain(BACKFILL);
    expect(await inherited()).toEqual([
      { id: 'run_a_source', recovery_inherited_ai_tokens: 0 },
      { id: 'run_b_child', recovery_inherited_ai_tokens: 40 },
      { id: 'run_c_orphan', recovery_inherited_ai_tokens: 0 },
      { id: 'run_d_other_ws', recovery_inherited_ai_tokens: 0 },
    ]);
  });
});
