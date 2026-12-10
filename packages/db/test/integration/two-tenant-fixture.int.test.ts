import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKSPACE_SETTING } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { seedTwoTenants, type TenantSeed } from '../../../../test/harness/two-tenant.js';

const suffix = randomBytes(4).toString('hex');
const API_LOGIN = `relay_api_tt_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');

let db: TestDatabase;
let apiPool: pg.Pool;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const u = new URL(db.url);
  u.username = API_LOGIN;
  u.password = PASSWORD;
  apiPool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  apiPool.on('error', () => undefined);
});

afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

/** One row per kind the fixture promises, found by the tenant's own ids. */
async function kinds(q: pg.Pool | pg.PoolClient, t: TenantSeed): Promise<Record<string, number>> {
  const one = async (sql: string, params: unknown[]): Promise<number> =>
    (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]?.n ??
    -1;
  return {
    workspace: await one('workspaces WHERE id = $1 AND org_id = $2', [t.workspaceId, t.orgId]),
    org_membership: await one('org_memberships WHERE user_id = $1 AND org_id = $2', [
      t.userId,
      t.orgId,
    ]),
    workspace_membership: await one(
      'workspace_memberships WHERE user_id = $1 AND workspace_id = $2',
      [t.userId, t.workspaceId],
    ),
    api_key: await one('api_keys WHERE id = $1 AND workspace_id = $2', [t.apiKeyId, t.workspaceId]),
    workflow: await one('workflows WHERE id = $1 AND workspace_id = $2', [
      t.workflowId,
      t.workspaceId,
    ]),
    run: await one(`runs WHERE id = $1 AND workspace_id = $2 AND status = 'waiting_approval'`, [
      t.runId,
      t.workspaceId,
    ]),
    approval: await one(`approvals WHERE id = $1 AND workspace_id = $2 AND run_id = $3`, [
      t.approvalId,
      t.workspaceId,
      t.runId,
    ]),
    secret: await one('secrets WHERE name = $1 AND workspace_id = $2', [
      t.secretName,
      t.workspaceId,
    ]),
    connection: await one('connections WHERE name = $1 AND workspace_id = $2', [
      t.connectionName,
      t.workspaceId,
    ]),
    budget: await one(`ai_budgets WHERE workspace_id = $1 AND scope = 'workspace'`, [
      t.workspaceId,
    ]),
  };
}

const ALL_ONE = {
  workspace: 1,
  org_membership: 1,
  workspace_membership: 1,
  api_key: 1,
  workflow: 1,
  run: 1,
  approval: 1,
  secret: 1,
  connection: 1,
  budget: 1,
};

describe('two-tenant fixture', () => {
  it('REQ-704: seeds A in the default workspace and B in its own org, with a row of every kind', async () => {
    const { a, b } = await seedTwoTenants(db.pool);
    expect(a).toMatchObject({ orgId: 'org_default', workspaceId: 'ws_default' });
    expect(b.orgId).toMatch(/^org_b/);
    expect(b.workspaceId).toMatch(/^ws_b/);
    expect(await kinds(db.pool, a)).toEqual(ALL_ONE);
    expect(await kinds(db.pool, b)).toEqual(ALL_ONE);
  });

  it('REQ-704: with a fresh A both tenants have their own org and share no id', async () => {
    const { a, b } = await seedTwoTenants(db.pool, { a: 'fresh' });
    expect(a.orgId).not.toBe('org_default');
    expect(await kinds(db.pool, a)).toEqual(ALL_ONE);
    const shared = Object.values(a).filter((v) => Object.values(b).includes(v));
    expect(shared).toEqual([]);
  });

  it('REQ-704: each call gives fresh ids, so a file can seed more than once', async () => {
    const first = await seedTwoTenants(db.pool);
    const second = await seedTwoTenants(db.pool);
    expect(second.a.workflowId).not.toBe(first.a.workflowId);
    expect(second.b.orgId).not.toBe(first.b.orgId);
    expect(await kinds(db.pool, second.b)).toEqual(ALL_ONE);
  });

  it("REQ-704: keys use the caller's minting, and the default key can't authenticate", async () => {
    const minted: string[] = [];
    const { a } = await seedTwoTenants(db.pool, {
      a: 'fresh',
      mintApiKey: () => {
        const token = `rly_test_${randomBytes(18).toString('hex')}`;
        minted.push(token);
        return {
          token,
          prefix: token.slice(0, 17),
          secretSha256: createHash('sha256').update(token).digest(),
        };
      },
    });
    expect(minted).toHaveLength(2);
    expect(a.apiKeyToken).toBe(minted[0]);
    const stored = await db.pool.query<{ secret_sha256: Buffer }>(
      'SELECT secret_sha256 FROM api_keys WHERE id = $1',
      [a.apiKeyId],
    );
    expect(
      stored.rows[0]?.secret_sha256.equals(createHash('sha256').update(a.apiKeyToken).digest()),
    ).toBe(true);
    const inert = await seedTwoTenants(db.pool);
    // A key is rly_<env>_ plus 36 characters; this one is a character short.
    expect(inert.a.apiKeyToken).toMatch(/^rly_test_[0-9a-f]{35}$/);
  });

  it("REQ-704: as the api with A's workspace set, A's seeded rows show and B's don't", async () => {
    const { a, b } = await seedTwoTenants(db.pool, { a: 'fresh' });
    const c = await apiPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1, $2, true)', [WORKSPACE_SETTING, a.workspaceId]);
      expect(await kinds(c, a)).toEqual(ALL_ONE);
      // org_memberships and workspaces are held to A's org and workspace too.
      expect(await kinds(c, b)).toEqual(
        Object.fromEntries(Object.keys(ALL_ONE).map((k) => [k, 0])),
      );
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
