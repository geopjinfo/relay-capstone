import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditRepository,
  createDb,
  createOrgPlanRepository,
  createPool,
  createPurgeRepository,
  createRetentionRepository,
  createUnitOfWork,
} from '@relay/db';
import { createRetentionJob } from '../../../src/services/retention-service.js';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-753 against a real database: the api login reads the org plan under RLS, and the purge
// role deletes only the purged workspace's runs.

const API_LOGIN = `relay_api_ret_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
let db: TestDatabase;
let apiPool: pg.Pool;
let purgePool: pg.Pool;

function poolAs(url: URL, name: string): pg.Pool {
  return createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: name,
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const api = new URL(db.url);
  api.username = API_LOGIN;
  api.password = PASSWORD;
  apiPool = poolAs(api, 'relay-api:test');
  const purge = new URL(db.url);
  purge.searchParams.set('options', '-c role=relay_purge');
  purgePool = poolAs(purge, 'relay-purge');
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_b', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_b', 'org_b', 'B');
    INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_b', 'team', '{"retention_days": 10}')`);
});
afterAll(async () => {
  await apiPool.end();
  await purgePool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

/** A run of the workspace that succeeded `daysAgo` days ago, its job done. */
async function oldRun(workspaceId: string, daysAgo: number): Promise<string> {
  const wf = await insertWorkflow(db.pool, { workspaceId });
  const id = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                       workspace_id, finished_at)
     SELECT $1, w.id, w.definition, 'succeeded', 'manual', '{}', $2, $3,
            now() - make_interval(days => $4)
       FROM workflows w WHERE w.id = $5`,
    [id, randomBytes(16).toString('hex'), workspaceId, daysAgo, wf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, workspace_id) VALUES ($1, 'done', now(), $2)`,
    [id, workspaceId],
  );
  return id;
}

function jobFor(workspaceId: string) {
  const scope = { workspaceId };
  return createRetentionJob({
    apiUow: createUnitOfWork(
      createDb(apiPool),
      (ex) => ({
        retention: createRetentionRepository(ex, scope),
        audit: createAuditRepository(ex, scope),
        plans: createOrgPlanRepository(ex, scope),
      }),
      { workspaceId },
    ),
    purgeUow: createUnitOfWork(createDb(purgePool), (ex) => ({
      purge: createPurgeRepository(ex, scope),
    })),
    workspaceId,
    batch: 100,
    everyMs: 60_000,
    log: pino({ level: 'silent' }),
  });
}

async function exists(id: string): Promise<boolean> {
  return (await db.pool.query('SELECT 1 FROM runs WHERE id = $1', [id])).rowCount === 1;
}

describe('retention per org (REQ-753)', () => {
  it("REQ-753: one org's plan purges its own workspace and never another org's runs", async () => {
    const homeOld = await oldRun('ws_default', 40);
    const bOld = await oldRun('ws_b', 40);
    const bNew = await oldRun('ws_b', 3);

    // org_default is on the unlimited plan and its workspace keeps everything.
    expect(await jobFor('ws_default').pass()).toBe(0);
    expect(await exists(homeOld)).toBe(true);

    // org_b's plan keeps 10 days though ws_b set no retention of its own.
    expect(await jobFor('ws_b').pass()).toBe(1);
    expect(await exists(bOld)).toBe(false);
    expect(await exists(bNew)).toBe(true);
    expect(await exists(homeOld)).toBe(true);

    const audit = await db.pool.query<{ summary: unknown }>(
      `SELECT summary FROM audit_events WHERE action = 'purge_batch' AND workspace_id = 'ws_b'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.summary).toMatchObject({
      older_than_days: 10,
      workspace_days: null,
      plan_days: 10,
      purged: 1,
    });
  });
});
