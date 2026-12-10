import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createOrgPlanRepository, createPool } from '@relay/db';
import { catalogPlan, trialOrgLimits } from '@relay/engine';
import { SHOWCASE_SEED_IDS } from '../../../src/setup/demo-showcase.js';
import {
  provisionTrialOrg,
  TRIAL_ORG_ID,
  TRIAL_WORKSPACE_ID,
} from '../../../src/setup/trial-org.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const PACK_DATA = new URL('../../../../../pack/data/', import.meta.url);
const TEMPLATES = new URL('../../../../../templates/', import.meta.url);
const pack = z
  .object({
    workflows: z.array(
      z.object({ id: z.string(), trigger: z.object({ secret: z.string().optional() }) }),
    ),
  })
  .parse(JSON.parse(readFileSync(new URL('seed_workflows.json', PACK_DATA), 'utf8'))).workflows;
const PACK_IDS = pack.map((w) => w.id);
const PACK_SECRETS = pack.flatMap((w) =>
  w.trigger.secret === undefined ? [] : [w.trigger.secret],
);
const SEED_IDS = [...PACK_IDS, ...SHOWCASE_SEED_IDS].sort();

let db: TestDatabase;
const run = () =>
  provisionTrialOrg({
    databaseUrl: db.url,
    packDataDir: PACK_DATA,
    templatesDir: TEMPLATES,
    log: () => undefined,
  });

type Row = {
  id: string;
  slug: string;
  status: string;
  definition: { trigger: { secret?: string } };
};
const trialWorkflows = async () =>
  (
    await db.pool.query<Row>(
      'SELECT id, slug, status, definition FROM workflows WHERE workspace_id = $1 ORDER BY slug',
      [TRIAL_WORKSPACE_ID],
    )
  ).rows;
const defaultWorkflowCount = async () =>
  Number(
    (
      await db.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM workflows WHERE workspace_id = 'ws_default'`,
      )
    ).rows[0]?.n,
  );

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

describe('the hosted trial demo org (REQ-719)', () => {
  let before: number;

  it('REQ-719: makes the org, its workspace, the trial plan and the demo workflows in that workspace', async () => {
    before = await defaultWorkflowCount();
    const first = await run();
    expect(first).toMatchObject({ org: 'created', workspace: 'created', plan: 'created' });
    expect([...first.inserted].sort()).toEqual(SEED_IDS);
    expect(first.existing).toEqual([]);
    const ws = await db.pool.query(`SELECT org_id FROM workspaces WHERE id = $1`, [
      TRIAL_WORKSPACE_ID,
    ]);
    expect(ws.rows).toEqual([{ org_id: TRIAL_ORG_ID }]);
    const rows = await trialWorkflows();
    expect(rows.map((r) => r.slug)).toEqual(SEED_IDS);
    for (const r of rows) {
      expect(r.status).toBe('published');
      // Server-picked ids, as every multi-mode workflow gets (REQ-705).
      expect(r.id).toMatch(/^wf_[0-9A-HJKMNP-TV-Z]{26}$/);
      // The pack's webhook secrets are public; the org's hooks get fresh ones.
      if (r.definition.trigger.secret !== undefined)
        expect(PACK_SECRETS).not.toContain(r.definition.trigger.secret);
    }
  });

  it('REQ-719: the org runs on the free plan with the trial override, read as the api reads it', async () => {
    const plan = await db.pool.query<{
      plan_key: string;
      limits: unknown;
      limits_override: unknown;
    }>('SELECT plan_key, limits, limits_override FROM org_plans WHERE org_id = $1', [TRIAL_ORG_ID]);
    expect(plan.rows[0]?.plan_key).toBe('free');
    expect(plan.rows[0]?.limits).toEqual(catalogPlan('free').limits);
    const pool = createPool(
      {
        connectionString: db.url,
        max: 1,
        applicationName: 'trial-org-test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 5_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const read = await createOrgPlanRepository(createDb(pool), {
        workspaceId: TRIAL_WORKSPACE_ID,
      }).current();
      expect(read).toEqual({ planKey: 'free', limits: trialOrgLimits() });
      // The REQ-486 limits that map: the trial's pool of 50 live runs, one shared login, one
      // day of runs, and tighter monthly counts than free.
      expect(read?.limits).toMatchObject({
        queued_jobs: 50,
        members: 1,
        workspaces: 1,
        retention_days: 1,
        ai_spend_micros_per_month: 0,
      });
      expect(read?.limits.runs_per_month).toBeLessThan(
        catalogPlan('free').limits.runs_per_month ?? 0,
      );
      expect(read?.limits.workflows).toBeGreaterThanOrEqual(SEED_IDS.length);
    } finally {
      await pool.end();
    }
  });

  it('REQ-719: a second run changes nothing, keeps an operator override and restores a deleted seed', async () => {
    const ids = (await trialWorkflows()).map((r) => r.id);
    await db.pool.query(
      `UPDATE org_plans SET limits_override = '{"runs_per_month": 42}' WHERE org_id = $1`,
      [TRIAL_ORG_ID],
    );
    const again = await run();
    expect(again).toMatchObject({ org: 'existing', workspace: 'existing', plan: 'existing' });
    expect(again.inserted).toEqual([]);
    expect([...again.existing].sort()).toEqual(SEED_IDS);
    expect((await trialWorkflows()).map((r) => r.id)).toEqual(ids);
    const override = await db.pool.query<{ limits_override: unknown }>(
      'SELECT limits_override FROM org_plans WHERE org_id = $1',
      [TRIAL_ORG_ID],
    );
    expect(override.rows[0]?.limits_override).toEqual({ runs_per_month: 42 });

    const gone = SHOWCASE_SEED_IDS[0];
    // One transaction: the published-version reference is checked at commit.
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM workflows WHERE workspace_id = $1 AND slug = $2',
        [TRIAL_WORKSPACE_ID, gone],
      );
      await client.query('DELETE FROM workflow_versions WHERE workflow_id = $1', [rows[0]?.id]);
      await client.query('DELETE FROM workflows WHERE id = $1', [rows[0]?.id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    expect((await run()).inserted).toEqual([gone]);
    expect((await trialWorkflows()).map((r) => r.slug)).toEqual(SEED_IDS);
  });

  it('REQ-719: the default org is untouched, so single mode is unaffected', async () => {
    expect(await defaultWorkflowCount()).toBe(before);
    const plan = await db.pool.query(
      `SELECT plan_key, limits_override FROM org_plans WHERE org_id = 'org_default'`,
    );
    expect(plan.rows).toEqual([{ plan_key: 'unlimited', limits_override: null }]);
  });

  it('REQ-719: refuses a workspace id another org already holds', async () => {
    await expect(
      provisionTrialOrg({
        databaseUrl: db.url,
        orgId: 'org_other_trial',
        workspaceId: 'ws_default',
        packDataDir: PACK_DATA,
        templatesDir: TEMPLATES,
        log: () => undefined,
      }),
    ).rejects.toThrow(/belongs to org_default/);
    const org = await db.pool.query(`SELECT id FROM organizations WHERE id = 'org_other_trial'`);
    expect(org.rows).toEqual([]);
  });
});
