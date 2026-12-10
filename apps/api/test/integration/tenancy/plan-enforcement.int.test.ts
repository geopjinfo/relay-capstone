import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ErrorBody } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-752: plan limits refuse at their enforcement points in multi mode, on a relay_api login so
// the org count goes through the owner's function; single mode's install is never held.
const B = 'ws_plan_b';
// C has one run a month and a failed run to recover; D has no workflows to spare.
const C = 'ws_plan_c';
const D = 'ws_plan_d';
const JSON_TYPE = { 'content-type': 'application/json' };
const MULTI = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_RECOVERY: 'true',
  RELAY_TEMPLATES: 'true',
};
let seq = 0;

async function key(owner: ApiHarness, workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(owner.db, { workspaceId }).create({
    id: `key_plan${String(++seq).padStart(5, '0')}`,
    name: 'plan',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write', 'runs:write'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

const create = (h: ApiHarness, headers: Record<string, string>, id: string) =>
  h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({
      id,
      name: id,
      trigger: { type: 'manual' },
      entry: 'done',
      limits: { max_steps: 5 },
      nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
    }),
  });

async function published(h: ApiHarness, headers: Record<string, string>, id: string) {
  const made = await create(h, headers, id);
  expect(made.statusCode, made.body).toBe(201);
  const wf = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
  const pub = await h.app.inject({ method: 'POST', url: `/workflows/${wf}/publish`, headers });
  expect(pub.statusCode, pub.body).toBe(200);
  return { wf, made };
}

const trigger = (h: ApiHarness, headers: Record<string, string>, workflow: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });

describe('plan limits in multi mode (REQ-752)', () => {
  let owner: ApiHarness;
  let h: ApiHarness;
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startRecoveryApi({ env: MULTI });
    await owner.tdb.pool.query(`INSERT INTO organizations (id, name)
        VALUES ('org_plan_b', 'B'), ('org_plan_c', 'C'), ('org_plan_d', 'D');
      INSERT INTO workspaces (id, org_id, name)
        VALUES ('${B}', 'org_plan_b', 'B'), ('${C}', 'org_plan_c', 'C'), ('${D}', 'org_plan_d', 'D');
      INSERT INTO org_plans (org_id, plan_key, limits)
        VALUES ('org_plan_b', 'free', '{"runs_per_month": 2, "workflows": 1}'),
          ('org_plan_c', 'free', '{"runs_per_month": 1}'),
          ('org_plan_d', 'free', '{"workflows": 0}')`);
    const login = `relay_plan_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await owner.tdb.pool.query(
      `CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`,
    );
    const url = new URL(owner.tdb.url);
    url.username = login;
    url.password = password;
    h = await startApi({
      database: owner.tdb,
      purgeLogin: false,
      env: { ...MULTI, DATABASE_URL: url.toString() },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it("REQ-752: the plan's last workflow is created with the warning header, the next is 409 plan_limit_reached", async () => {
    const b = await key(owner, B);
    const { wf, made } = await published(h, b, 'plan_flow');
    expect(made.headers['relay-plan-warning']).toBe('workflows; used=1; limit=1');
    const refused = await create(h, b, 'plan_flow_two');
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.workflows', message: '1 of 1 used' }],
    });

    const first = await trigger(h, b, wf);
    expect(first.statusCode, first.body).toBe(202);
    expect(first.headers['relay-plan-warning']).toBeUndefined();
    const last = await trigger(h, b, wf);
    expect(last.statusCode, last.body).toBe(202);
    expect(last.headers['relay-plan-warning']).toBe('runs_per_month; used=2; limit=2');
    const over = await trigger(h, b, wf);
    expect(over.statusCode, over.body).toBe(409);
    const error = ErrorBody.parse(JSON.parse(over.body)).error;
    expect(error.code).toBe('plan_limit_reached');
    expect(error.message).toContain('allows 2 runs per month');
    expect(error.details).toEqual([
      {
        code: 'plan_limit_reached',
        path: 'plan.limits.runs_per_month',
        message: '2 of 2 used',
      },
    ]);
  });

  it('REQ-752: a refused workflow create or template instantiate writes nothing', async () => {
    const d = await key(owner, D);
    const rows = async () =>
      (
        await owner.tdb.pool.query<{ workflows: string; versions: string; audit: string }>(
          `SELECT (SELECT count(*) FROM workflows WHERE workspace_id = $1) AS workflows,
             (SELECT count(*) FROM workflow_versions WHERE workspace_id = $1) AS versions,
             (SELECT count(*) FROM audit_events WHERE workspace_id = $1) AS audit`,
          [D],
        )
      ).rows[0];
    const before = await rows();
    const refused = await create(h, d, 'plan_none');
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error.message).toContain(
      'move to a larger plan',
    );
    const fromTemplate = await h.app.inject({
      method: 'POST',
      url: '/templates/wf_runaway/instantiate',
      headers: { ...d, ...JSON_TYPE },
      payload: '{}',
    });
    expect(fromTemplate.statusCode, fromTemplate.body).toBe(409);
    expect(ErrorBody.parse(JSON.parse(fromTemplate.body)).error.code).toBe('plan_limit_reached');
    expect(await rows()).toEqual(before);
    expect(before).toEqual({ workflows: '0', versions: '0', audit: '0' });
  });

  it('REQ-752: a recovery past the month is 409 plan_limit_reached and starts nothing, as a re-run', async () => {
    const c = await key(owner, C);
    const { source, workflow } = await failedRecoverySource(owner.tdb.pool, { workspaceId: C });
    const runs = async () =>
      (
        await owner.tdb.pool.query<{ n: string }>(
          'SELECT count(*) AS n FROM runs WHERE workflow_id = $1',
          [workflow],
        )
      ).rows[0]?.n;
    const recover = () =>
      h.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: { ...c, ...JSON_TYPE },
        payload: JSON.stringify({ confirm: true }),
      });
    // The failed source is this month's one run.
    const refused = await recover();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(ErrorBody.parse(JSON.parse(refused.body)).error).toEqual({
      code: 'plan_limit_reached',
      message:
        "This organization's plan allows 1 runs per month and 1 are used; new runs start again next UTC month, or sooner on a larger plan",
    });
    expect(await runs()).toBe('1');
    await owner.tdb.pool.query(
      `UPDATE org_plans SET limits = '{"runs_per_month": 2}' WHERE org_id = 'org_plan_c'`,
    );
    const recovered = await recover();
    expect(recovered.statusCode, recovered.body).toBe(202);
    expect(await runs()).toBe('2');
  });

  it("REQ-752: another org's plan never holds this org's creates and triggers", async () => {
    const a = await key(owner, DEFAULT_WORKSPACE_ID);
    const { wf, made } = await published(h, a, 'plan_free_flow');
    expect(made.headers['relay-plan-warning']).toBeUndefined();
    expect((await trigger(h, a, wf)).statusCode).toBe(202);
  });
});

describe('plan limits in single mode (REQ-752)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    // Even a plan row of zeros on the install's org is never read in single mode.
    await h.tdb.pool.query(
      `UPDATE org_plans SET limits = '{"runs_per_month": 0, "workflows": 0}' WHERE org_id = 'org_default'`,
    );
  });
  afterAll(async () => h.close());

  it('REQ-752: single mode creates and triggers as before, with no plan header', async () => {
    const a = await key(h, DEFAULT_WORKSPACE_ID);
    const { wf, made } = await published(h, a, 'single_flow');
    expect(made.headers['relay-plan-warning']).toBeUndefined();
    const run = await trigger(h, a, wf);
    expect(run.statusCode, run.body).toBe(202);
    expect(run.headers['relay-plan-warning']).toBeUndefined();
  });
});
