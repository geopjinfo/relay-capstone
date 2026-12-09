import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkRlsCoverage, RLS_EXCEPTIONS, type RlsException } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db.drop();
});

async function violationsAfter(sql: string, exceptions?: readonly RlsException[]) {
  const c = await db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql);
    return await checkRlsCoverage(c, exceptions);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

const WS_POLICY = `CREATE POLICY t_api_workspace ON rls_probe AS RESTRICTIVE TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true))`;

describe('RLS coverage lint', () => {
  it('REQ-703: every table in the migrated schema passes the tenant rules', async () => {
    expect(await checkRlsCoverage(db.pool)).toEqual([]);
  });

  it('REQ-703: every exception names its rule and a reason', () => {
    for (const e of RLS_EXCEPTIONS) {
      expect(e.reason.length, e.table).toBeGreaterThan(20);
      expect(['workspace', 'org']).toContain(e.rule);
    }
  });

  it('REQ-703: a new table with a workspace_id and no policy fails', async () => {
    const v = await violationsAfter(`CREATE TABLE rls_probe (id text, workspace_id text)`);
    expect(v).toEqual([
      { table: 'rls_probe', rule: 'workspace', problem: 'row-level security is off' },
      {
        table: 'rls_probe',
        rule: 'workspace',
        problem: 'expected one restrictive relay_api workspace policy for all commands, found 0',
      },
    ]);
  });

  it('REQ-703: the same table with RLS on and the restrictive api policy passes', async () => {
    const v = await violationsAfter(
      `CREATE TABLE rls_probe (id text, workspace_id text);
       ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY; ${WS_POLICY}`,
    );
    expect(v).toEqual([]);
  });

  it('REQ-703: a permissive policy, a wrong expression or a policy for one command fails', async () => {
    for (const policy of [
      `CREATE POLICY p ON rls_probe TO relay_api USING (workspace_id = current_setting('relay.workspace_id', true))`,
      `CREATE POLICY p ON rls_probe AS RESTRICTIVE TO relay_api USING (true) WITH CHECK (true)`,
      `CREATE POLICY p ON rls_probe AS RESTRICTIVE FOR SELECT TO relay_api
         USING (workspace_id = current_setting('relay.workspace_id', true))`,
      `CREATE POLICY p ON rls_probe AS RESTRICTIVE TO relay_worker
         USING (workspace_id = current_setting('relay.workspace_id', true))
         WITH CHECK (workspace_id = current_setting('relay.workspace_id', true))`,
    ]) {
      const v = await violationsAfter(
        `CREATE TABLE rls_probe (id text, workspace_id text);
         ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY; ${policy}`,
      );
      expect(
        v.map((x) => x.problem),
        policy,
      ).toEqual(['expected one restrictive relay_api workspace policy for all commands, found 0']);
    }
  });

  it('REQ-703: forcing RLS on a tenant table fails, because it would hold the owner too', async () => {
    const v = await violationsAfter(
      `CREATE TABLE rls_probe (id text, workspace_id text);
       ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY; ALTER TABLE rls_probe FORCE ROW LEVEL SECURITY;
       ${WS_POLICY}`,
    );
    expect(v).toEqual([
      { table: 'rls_probe', rule: 'workspace', problem: 'row-level security is forced' },
    ]);
  });

  it('REQ-703: a table with an org_id needs the org policy', async () => {
    const bare = await violationsAfter(
      `CREATE TABLE rls_probe (id text, org_id text); ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY`,
    );
    expect(bare).toEqual([
      {
        table: 'rls_probe',
        rule: 'org',
        problem: 'expected one restrictive relay_api org policy for all commands, found 0',
      },
    ]);
    const ok = await violationsAfter(
      `CREATE TABLE rls_probe (id text, org_id text); ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY;
       CREATE POLICY p ON rls_probe AS RESTRICTIVE TO relay_api
         USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                           WHERE workspaces.id = current_setting('relay.workspace_id', true)))
         WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                                WHERE workspaces.id = current_setting('relay.workspace_id', true)))`,
    );
    expect(ok).toEqual([]);
  });

  it('REQ-703: a partition the api can read directly fails', async () => {
    const v = await violationsAfter(
      `CREATE TABLE rls_probe (id text, workspace_id text) PARTITION BY LIST (workspace_id);
       ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY; ${WS_POLICY};
       CREATE TABLE rls_probe_a PARTITION OF rls_probe FOR VALUES IN ('a');
       GRANT SELECT ON rls_probe_a TO relay_api`,
    );
    expect(v).toEqual([
      {
        table: 'rls_probe_a',
        rule: 'partition',
        problem: 'the api holds a privilege on a partition',
      },
    ]);
  });

  it('REQ-703: an exception excuses only its table and rule, and a stale one is reported', async () => {
    const excused = await violationsAfter(
      `CREATE TABLE rls_probe (id text, workspace_id text); ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY`,
      [...RLS_EXCEPTIONS, { table: 'rls_probe', rule: 'workspace', reason: 'test fixture only' }],
    );
    expect(excused).toEqual([]);
    const stale = await checkRlsCoverage(db.pool, [
      ...RLS_EXCEPTIONS,
      { table: 'runs', rule: 'workspace', reason: 'runs passes, so this is stale' },
    ]);
    expect(stale).toEqual([
      {
        table: 'runs',
        rule: 'stale_exception',
        problem: 'the workspace exception no longer matches a failing table; remove it',
      },
    ]);
  });

  it('REQ-703: a partition the api can only truncate, or read by column, fails', async () => {
    for (const grant of [
      'GRANT TRUNCATE ON rls_probe_a TO relay_api',
      'GRANT SELECT (id) ON rls_probe_a TO relay_api',
    ]) {
      const v = await violationsAfter(
        `CREATE TABLE rls_probe (id text, workspace_id text) PARTITION BY LIST (workspace_id);
         ALTER TABLE rls_probe ENABLE ROW LEVEL SECURITY; ${WS_POLICY};
         CREATE TABLE rls_probe_a PARTITION OF rls_probe FOR VALUES IN ('a'); ${grant}`,
      );
      expect(
        v.map((x) => x.rule),
        grant,
      ).toEqual(['partition']);
    }
  });

  it('REQ-703: a tenant view the api can read fails unless it runs as the invoker', async () => {
    const definer = await violationsAfter(
      `CREATE VIEW rls_probe_v AS SELECT id, workspace_id FROM runs;
       GRANT SELECT ON rls_probe_v TO relay_api`,
    );
    expect(definer).toEqual([
      {
        table: 'rls_probe_v',
        rule: 'view',
        problem: 'the api can read a tenant view that runs with its owner rights',
      },
    ]);
    const invoker = await violationsAfter(
      `CREATE VIEW rls_probe_v WITH (security_invoker = true) AS SELECT id, workspace_id FROM runs;
       GRANT SELECT ON rls_probe_v TO relay_api`,
    );
    expect(invoker).toEqual([]);
  });

  it('REQ-703: an org table with RLS off fails, and a dropped workspace_id column is not a tenant table', async () => {
    const off = await violationsAfter(`CREATE TABLE rls_probe (id text, org_id text)`);
    expect(off.map((x) => x.problem)).toContain('row-level security is off');
    const dropped = await violationsAfter(
      `CREATE TABLE rls_probe (id text, workspace_id text); ALTER TABLE rls_probe DROP COLUMN workspace_id`,
    );
    expect(dropped).toEqual([]);
  });
});
