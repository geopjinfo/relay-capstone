import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkNameScope, GLOBAL_KEY_KINDS, GLOBAL_KEYS } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

async function violationsAfter(sql: string) {
  const c = await db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql);
    return await checkNameScope(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

describe('global-name audit', () => {
  it('REQ-706: every unique key in the migrated schema is per tenant or reviewed', async () => {
    expect(await checkNameScope(db.pool)).toEqual([]);
  });

  it('REQ-706: every reviewed key names a kind with a reason', () => {
    for (const [index, kind] of Object.entries(GLOBAL_KEYS)) {
      expect(GLOBAL_KEY_KINDS[kind].length, index).toBeGreaterThan(20);
    }
  });

  it('REQ-706: a new install-wide unique name fails until it is reviewed', async () => {
    const v = await violationsAfter(
      `CREATE TABLE name_probe (workspace_id text, name text);
       CREATE UNIQUE INDEX name_probe_name_key ON name_probe (lower(name))`,
    );
    expect(v).toEqual([
      {
        index: 'name_probe_name_key',
        table: 'name_probe',
        problem: 'unreviewed_global_key',
        columns: ['lower(name)'],
      },
    ]);
  });

  it('REQ-706: the same name made unique per workspace or per org passes', async () => {
    expect(
      await violationsAfter(
        `CREATE TABLE name_probe (workspace_id text, org_id text, name text);
         CREATE UNIQUE INDEX name_probe_ws_key ON name_probe (workspace_id, name);
         CREATE UNIQUE INDEX name_probe_org_key ON name_probe (name, org_id)`,
      ),
    ).toEqual([]);
  });

  it('REQ-706: a reviewed key that is dropped or gains a tenant column is reported as stale', async () => {
    const dropped = await violationsAfter(
      `ALTER TABLE run_event_cursors DROP CONSTRAINT run_event_cursors_pkey`,
    );
    expect(dropped).toEqual([
      { index: 'run_event_cursors_pkey', table: '', problem: 'stale_entry', columns: [] },
    ]);
    const scoped = await violationsAfter(
      `ALTER TABLE ai_prices DROP CONSTRAINT ai_prices_model_effective_key;
       ALTER TABLE ai_prices ADD COLUMN workspace_id text;
       ALTER TABLE ai_prices ADD CONSTRAINT ai_prices_model_effective_key
         UNIQUE (workspace_id, model, effective_from)`,
    );
    expect(scoped.map((x) => [x.index, x.problem])).toEqual([
      ['ai_prices_model_effective_key', 'stale_entry'],
    ]);
  });

  it('REQ-706: a client-picked name that a tenant writes is never reviewed as global', () => {
    // These were the candidates in the plan; each is keyed inside its workspace.
    for (const index of [
      'connections_pkey',
      'secrets_pkey',
      'workspace_templates_pkey',
      'prompts_pkey',
      'knowledge_bases_pkey',
      'workflows_workspace_slug_key',
    ]) {
      expect(Object.hasOwn(GLOBAL_KEYS, index), index).toBe(false);
    }
  });
});
