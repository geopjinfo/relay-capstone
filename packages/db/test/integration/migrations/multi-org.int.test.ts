import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createHierarchyRepository,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  migrate,
  WORKSPACE_SETTING,
} from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-452: v2 runs one organization, but nothing in the schema assumes it. A second org with two
// workspaces is plain rows, and every read through the api's role and its repositories stays in
// the workspace (and org) its transaction names.

const suffix = randomBytes(4).toString('hex');
const API_LOGIN = `relay_api_orgs_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const ORG_B = 'org_b';

interface Tenant {
  readonly org: string;
  readonly workspace: string;
  workflow: string;
  run: string;
  approval: string;
}

const TENANTS: Tenant[] = [
  { org: DEFAULT_ORG_ID, workspace: DEFAULT_WORKSPACE_ID },
  { org: DEFAULT_ORG_ID, workspace: 'ws_a2' },
  { org: ORG_B, workspace: 'ws_b1' },
  { org: ORG_B, workspace: 'ws_b2' },
].map((t) => ({ ...t, workflow: '', run: '', approval: '' }));

let db: TestDatabase;
let apiPool: pg.Pool;

function urlAs(login: string): string {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

/** Runs `fn` as the api login with `workspace` set, in a transaction that is always rolled back. */
async function asApi<T>(workspace: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await apiPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', [WORKSPACE_SETTING, workspace]);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function column(c: pg.PoolClient, sql: string): Promise<string[]> {
  const res = await c.query<{ v: string }>(sql);
  return res.rows.map((r) => r.v).sort();
}

async function expectRlsDenied(attempt: Promise<unknown>): Promise<void> {
  const err: unknown = await attempt.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toMatchObject({ code: '42501' });
  expect(err instanceof Error ? err.message : '').toMatch(/row-level security policy/);
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  apiPool = new pg.Pool({ connectionString: urlAs(API_LOGIN), max: 2 });
  apiPool.on('error', () => undefined);
  // The second org and its workspaces are ordinary rows: no flag, no migration.
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Org B')`, [ORG_B]);
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_a2', $1, 'A2'), ('ws_b1', $2, 'B1'),
       ('ws_b2', $2, 'B2')`,
    [DEFAULT_ORG_ID, ORG_B],
  );
  await db.pool.query(
    `INSERT INTO org_settings (org_id, key, value, version, changed_by)
     VALUES ($1, 'api_key', '900', 1, 'seed'), ($2, 'api_key', '5', 1, 'seed')`,
    [DEFAULT_ORG_ID, ORG_B],
  );
  await db.pool.query(`INSERT INTO org_plans (org_id, plan_key) VALUES ($1, 'team')`, [ORG_B]);
  for (const [i, t] of TENANTS.entries()) {
    t.workflow = await insertWorkflow(db.pool, { workspaceId: t.workspace });
    t.run = newRunId();
    t.approval = `apr_orgs_${String(i)}`;
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, workspace_id)
       SELECT $1, id, definition, 'waiting_approval', 'manual', workspace_id FROM workflows
        WHERE id = $2`,
      [t.run, t.workflow],
    );
    await db.pool.query(
      `INSERT INTO jobs (run_id, state, workspace_id) VALUES ($1, 'parked', $2)`,
      [t.run, t.workspace],
    );
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
       VALUES ($1, 1, 'gate', 'approval', 'waiting', $2)`,
      [t.run, t.workspace],
    );
    await db.pool.query(
      `INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
       VALUES ($1, $2, 'gate', 1, 'm', $3)`,
      [t.approval, t.run, t.workspace],
    );
  }
});

afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('REQ-452: two orgs with two workspaces each', () => {
  it('REQ-452: a second org needs only rows; each workspace gets its default project and no migration is pending', async () => {
    const projects = await db.pool.query<{ workspace_id: string; n: number }>(
      `SELECT workspace_id, count(*)::int AS n FROM projects GROUP BY workspace_id ORDER BY 1`,
    );
    expect(projects.rows).toEqual(
      TENANTS.map((t) => ({ workspace_id: t.workspace, n: 1 })).sort((a, b) =>
        a.workspace_id.localeCompare(b.workspace_id),
      ),
    );
    expect(await migrate({ databaseUrl: db.url })).toEqual([]);
  });

  it.each(TENANTS.map((t) => [t.workspace, t] as const))(
    'REQ-452: the api role in %s reads only its own workspace and org',
    async (_name, t) => {
      await asApi(t.workspace, async (c) => {
        expect(await column(c, 'SELECT id AS v FROM workflows')).toEqual([t.workflow]);
        expect(await column(c, 'SELECT id AS v FROM runs')).toEqual([t.run]);
        expect(await column(c, 'SELECT run_id AS v FROM jobs')).toEqual([t.run]);
        expect(await column(c, 'SELECT run_id AS v FROM steps')).toEqual([t.run]);
        expect(await column(c, 'SELECT id AS v FROM approvals')).toEqual([t.approval]);
        expect(await column(c, 'SELECT workspace_id AS v FROM projects')).toEqual([t.workspace]);
        expect(await column(c, 'SELECT id AS v FROM workspaces')).toEqual([t.workspace]);
        expect(await column(c, 'SELECT id AS v FROM organizations')).toEqual([t.org]);
        expect(await column(c, 'SELECT org_id AS v FROM org_settings')).toEqual([t.org]);
        // REQ-750: plans follow the same org boundary.
        expect(await column(c, 'SELECT org_id AS v FROM org_plans')).toEqual([t.org]);
      });
    },
  );

  it('REQ-452: the api role cannot write into another org, and updates there touch nothing', async () => {
    const home = TENANTS[0];
    const other = TENANTS[2];
    if (home === undefined || other === undefined) throw new Error('seed missing');
    await asApi(home.workspace, (c) =>
      expectRlsDenied(
        c.query(
          `INSERT INTO workflows (id, name, status, definition, workspace_id)
           VALUES ('wf_cross_org', 'x', 'draft', '{}', $1)`,
          [other.workspace],
        ),
      ),
    );
    await asApi(home.workspace, (c) =>
      expectRlsDenied(
        c.query(
          `INSERT INTO org_settings (org_id, key, value, version, changed_by)
           VALUES ($1, 'hook_ip', '1', 1, 'x')`,
          [ORG_B],
        ),
      ),
    );
    await asApi(home.workspace, async (c) => {
      const runs = await c.query(`UPDATE runs SET status = 'cancelled' WHERE id = $1`, [other.run]);
      const approvals = await c.query(`UPDATE approvals SET status = 'approved' WHERE id = $1`, [
        other.approval,
      ]);
      const settings = await c.query(`UPDATE org_settings SET value = '1' WHERE org_id = $1`, [
        ORG_B,
      ]);
      expect([runs.rowCount, approvals.rowCount, settings.rowCount]).toEqual([0, 0, 0]);
    });
    const still = await db.pool.query<{ status: string }>(
      'SELECT status FROM approvals WHERE id = $1',
      [other.approval],
    );
    expect(still.rows[0]).toEqual({ status: 'pending' });
  });

  it('REQ-452: scoped repositories on the api role return only their workspace, even with the filter dropped', async () => {
    const pool = createPool(
      {
        connectionString: urlAs(API_LOGIN),
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const kdb = createDb(pool);
      for (const t of TENANTS) {
        const scope = { workspaceId: t.workspace };
        const uow = createUnitOfWork(kdb, (ex) => createRepositories(ex, scope), scope);
        const seen = await uow.transaction(async (r) => ({
          ok: true as const,
          workflows: (await r.workflows.list()).map((w) => w.id),
          runs: (await r.runs.listPage({ limit: 50 })).runs.map((x) => x.id),
          approvals: (await r.approvals.list()).map((a) => a.id),
          foreign: await Promise.all(
            TENANTS.filter((o) => o !== t).map(async (o) => ({
              run: (await r.runs.load(o.run)) ?? null,
              approval: await r.approvals.findRunId(o.approval),
            })),
          ),
        }));
        expect(seen).toMatchObject({
          ok: true,
          workflows: [t.workflow],
          runs: [t.run],
          approvals: [t.approval],
        });
        for (const f of seen.foreign) expect(f).toEqual({ run: null, approval: null });
        // No repository filter at all: RLS alone still holds the line.
        const bare = createUnitOfWork(kdb, (ex) => createRepositories(ex), scope);
        const unfiltered = await bare.transaction(async (r) => ({
          ok: true as const,
          approvals: (await r.approvals.list()).map((a) => a.id),
        }));
        expect(unfiltered.approvals).toEqual([t.approval]);
        const hierarchy = createUnitOfWork(
          kdb,
          (ex) => createHierarchyRepository(ex, t.workspace),
          scope,
        );
        const tree = await hierarchy.transaction(async (h) => ({
          ok: true as const,
          org: (await h.organization())?.id,
        }));
        expect(tree.org).toBe(t.org);
      }
    } finally {
      await pool.end();
    }
  });

  it('REQ-452: the worker role still sees every workspace in every org', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      // The claims' scope (REQ-714): every workspace.
      await client.query(`SELECT set_config('relay.workspace_id', '*', true)`);
      expect(await column(client, 'SELECT id AS v FROM runs')).toEqual(
        TENANTS.map((t) => t.run).sort(),
      );
      expect(await column(client, 'SELECT id AS v FROM approvals')).toEqual(
        TENANTS.map((t) => t.approval).sort(),
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
