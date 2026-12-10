import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-765, migration 0154: each run carries its org plan's runtime limits from its insert.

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

describe('run runtime limits (migration 0154)', () => {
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

  it('REQ-765: plan values out of range or off-shape are left out of the stamp', async () => {
    await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
      {
        code_step_time_ms: 120_000,
        code_step_memory_bytes: 1.5,
        extension_nodes: ['code', null],
      },
    ]);
    expect(await stampOf(await insertRun())).toBeNull();
    await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
      { code_step_time_ms: 0, extension_nodes: ['send_email'] },
    ]);
    expect(await stampOf(await insertRun())).toEqual({ extension_nodes: ['send_email'] });
    await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
  });

  it('REQ-765: a recovery run keeps the limits its source run was created with', async () => {
    await db.pool.query(
      `UPDATE org_plans SET limits = '{"code_step_time_ms": 300}' WHERE org_id = 'org_default'`,
    );
    const source = await insertRun();
    await db.pool.query(
      `UPDATE org_plans SET limits = '{"code_step_time_ms": 50}' WHERE org_id = 'org_default'`,
    );
    const child = newRunId();
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, workspace_id, input, recovery_of)
       SELECT $1, workflow_id, definition_snapshot, 'manual', workspace_id, '{}', id FROM runs WHERE id = $2`,
      [child, source],
    );
    expect(await stampOf(child)).toEqual({ code_step_time_ms: 300 });
    expect(await stampOf(await insertRun())).toEqual({ code_step_time_ms: 50 });
    await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
  });

  it('REQ-765: a workspace whose org has no plan row runs with no stamp, as an unlimited plan', async () => {
    await db.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_default'`);
    try {
      expect(await stampOf(await insertRun())).toBeNull();
    } finally {
      await db.pool.query(
        `INSERT INTO org_plans (org_id, plan_key) VALUES ('org_default', 'unlimited')`,
      );
    }
  });

  it('REQ-765: the stamp carries the plan agent_turns within 1 to 20 (migration 0170)', async () => {
    try {
      await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
        { agent_turns: 4 },
      ]);
      expect(await stampOf(await insertRun())).toEqual({ agent_turns: 4 });
      await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
        { agent_turns: 21, extension_nodes: ['agent'] },
      ]);
      expect(await stampOf(await insertRun())).toEqual({ extension_nodes: ['agent'] });
      await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
        { agent_turns: '4' },
      ]);
      expect(await stampOf(await insertRun())).toBeNull();
    } finally {
      await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
    }
  });
});
