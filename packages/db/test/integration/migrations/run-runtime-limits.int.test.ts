import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-765, migration 0143: each run carries its org plan's runtime limits from its insert.

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

async function insertRun(): Promise<string> {
  const wf = await insertWorkflow(db.pool, { workspaceId: 'ws_default' });
  const id = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, workspace_id, input)
     SELECT $1, w.id, w.definition, 'manual', w.workspace_id, '{}' FROM workflows w WHERE w.id = $2`,
    [id, wf],
  );
  return id;
}

const stampOf = async (runId: string): Promise<unknown> =>
  (
    await db.pool.query<{ runtime_limits: unknown }>(
      'SELECT runtime_limits FROM runs WHERE id = $1',
      [runId],
    )
  ).rows[0]?.runtime_limits;

describe('run runtime limits (migration 0143)', () => {
  it('REQ-765: a run in an org whose plan sets no runtime limit has no stamp', async () => {
    await db.pool.query(
      `UPDATE org_plans SET limits = '{"runs_per_month": 5, "code_step_time_ms": null}' WHERE org_id = 'org_default'`,
    );
    expect(await stampOf(await insertRun())).toBeNull();
  });

  it("REQ-765: a run is stamped with only its plan's runtime keys, whatever the insert said", async () => {
    await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
      { runs_per_month: 5, code_step_memory_bytes: 8_388_608, extension_nodes: ['code'] },
    ]);
    const runId = await insertRun();
    expect(await stampOf(runId)).toEqual({
      code_step_memory_bytes: 8_388_608,
      extension_nodes: ['code'],
    });
    await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
    // A later plan change leaves the run's stamp as it was, and no role can rewrite it.
    expect(await stampOf(runId)).toEqual({
      code_step_memory_bytes: 8_388_608,
      extension_nodes: ['code'],
    });
    await expect(
      db.pool.query(`UPDATE runs SET runtime_limits = NULL WHERE id = $1`, [runId]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it("REQ-765: the api role, which reads only its own org's plan row, gets the stamp through the owner's function", async () => {
    await db.pool.query(
      `UPDATE org_plans SET limits = '{"code_step_time_ms": 200}' WHERE org_id = 'org_default'`,
    );
    const wf = await insertWorkflow(db.pool, { workspaceId: 'ws_default' });
    const id = newRunId();
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE relay_api');
      await c.query(`SELECT set_config('relay.workspace_id', 'ws_default', true)`);
      await c.query(
        `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, workspace_id, input)
         SELECT $1, w.id, w.definition, 'manual', w.workspace_id, '{}' FROM workflows w WHERE w.id = $2`,
        [id, wf],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    expect(await stampOf(id)).toEqual({ code_step_time_ms: 200 });
    await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
  });
});
