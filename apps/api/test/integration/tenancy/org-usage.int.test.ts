import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  OrgUsage,
  OrgWorkspace,
  SwitcherOrg,
  usageLevel,
  type UsageLine,
} from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-755: the org usage route on a multi-mode api, through a relay_api login, so every count
// goes through the owner's function and the plan through the api role's row policies.
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
};
const JSON_TYPE = { 'content-type': 'application/json' };
let owner: ApiHarness;
let h: ApiHarness;

interface Person {
  readonly id: string;
  readonly headers: Record<string, string>;
}

async function person(email: string): Promise<Person> {
  const id = `usr_${randomUUID()}`;
  await owner.db.insertInto('users').values({ id, email }).execute();
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
  return { id, headers: { cookie, 'x-relay-csrf': '1' } };
}

const get = (who: Person, url: string) =>
  h.app.inject({ method: 'GET', url, headers: who.headers });

let ana: Person;
let zed: Person;
let mo: Person;
let stranger: Person;

// Ana's org with two workspaces; Zed is an admin and Mo a plain member.
async function team(slug: string): Promise<{ orgId: string; first: string; second: string }> {
  const made = await h.app.inject({
    method: 'POST',
    url: '/orgs',
    headers: { ...ana.headers, ...JSON_TYPE },
    payload: JSON.stringify({ name: slug, slug }),
  });
  expect(made.statusCode, made.body).toBe(201);
  const org = SwitcherOrg.parse(JSON.parse(made.body));
  const first = org.workspaces[0]?.id ?? '';
  // The free plan allows one workspace; each test sets the limits it reads.
  await owner.tdb.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = $1`, [org.id]);
  const ws = await h.app.inject({
    method: 'POST',
    url: `/orgs/${slug}/workspaces`,
    headers: { ...ana.headers, ...JSON_TYPE },
    payload: JSON.stringify({ name: 'Second', slug: 'second' }),
  });
  expect(ws.statusCode, ws.body).toBe(201);
  const second = OrgWorkspace.parse(JSON.parse(ws.body)).id;
  await owner.db
    .insertInto('org_memberships')
    .values([
      { user_id: zed.id, org_id: org.id, role: 'admin' },
      { user_id: mo.id, org_id: org.id, role: 'member' },
    ])
    .execute();
  return { orgId: org.id, first, second };
}

async function workflow(workspaceId: string, id: string): Promise<void> {
  await insertWorkflow(owner.tdb.pool, { id, workspaceId });
}

async function run(workspaceId: string, workflowId: string, input: string): Promise<void> {
  await owner.tdb.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, input, trace_id,
                       workspace_id)
     SELECT $1, w.id, w.definition, 'manual', $2, $3, $4 FROM workflows w WHERE w.id = $5`,
    [`run_${randomUUID()}`, input, randomBytes(16).toString('hex'), workspaceId, workflowId],
  );
}

const line = (u: OrgUsage, metric: UsageLine['metric']): UsageLine => {
  const found = u.lines.find((l) => l.metric === metric);
  if (found === undefined) throw new Error(`no ${metric} line`);
  return found;
};

beforeAll(async () => {
  setTenancyMode('multi');
  owner = await startApi({ env: ENV });
  ana = await person('ana@example.com');
  zed = await person('zed@example.com');
  mo = await person('mo@example.com');
  stranger = await person('stranger@example.com');
  const login = `relay_ou_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
  });
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
});

describe('org usage (REQ-755)', () => {
  it("REQ-755: owners and admins read every metric's use and the plan's limit, split by workspace", async () => {
    const { orgId, first, second } = await team('usage-lines');
    await owner.tdb.pool.query(
      `UPDATE org_plans SET plan_key = 'team', limits = $2 WHERE org_id = $1`,
      [
        orgId,
        JSON.stringify({
          runs_per_month: 5,
          steps_per_month: 1000,
          ai_spend_micros_per_month: 1_000_000,
          members: 10,
          workspaces: 2,
          workflows: 3,
          storage_bytes: 1_000_000_000,
        }),
      ],
    );
    await workflow(first, 'wf_usage_a');
    await workflow(first, 'wf_usage_b');
    await workflow(second, 'wf_usage_c');
    await run(first, 'wf_usage_a', '{"a": 1}');
    await run(first, 'wf_usage_a', '{"a": 2}');
    await run(first, 'wf_usage_b', '{"a": 3}');
    await run(second, 'wf_usage_c', '{"a": 4}');
    const res = await get(zed, '/orgs/usage-lines/usage');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const u = OrgUsage.parse(JSON.parse(res.body));
    expect(u.plan).toBe('team');
    expect(u.period_start.slice(8)).toMatch(/^01T00:00:00(\.000)?Z$/);
    expect(Date.parse(u.period_end)).toBeGreaterThan(Date.parse(u.period_start));
    // RELAY_USAGE_METERING is off: every number is live and no rollup time is claimed.
    expect(u.counted_at).toBeNull();
    expect(u.lines.map((l) => [l.metric, l.used, l.limit])).toEqual([
      ['runs', 4, 5],
      ['steps', 0, 1000],
      ['ai_spend_micros', 0, 1_000_000],
      ['members', 3, 10],
      ['workspaces', 2, 2],
      ['workflows', 3, 3],
      ['storage_bytes', line(u, 'storage_bytes').used, 1_000_000_000],
    ]);
    expect(line(u, 'storage_bytes').used).toBeGreaterThan(0);
    expect(line(u, 'runs').by_workspace).toEqual(
      [
        { workspace_id: first, used: 3 },
        { workspace_id: second, used: 1 },
      ].sort((a, b) => (a.workspace_id < b.workspace_id ? -1 : 1)),
    );
    expect(line(u, 'workspaces').by_workspace).toEqual([]);
    expect((await get(ana, '/orgs/usage-lines/usage')).statusCode).toBe(200);
  });

  it('REQ-755: usageLevel reads the lines as warning from 80% and over at the limit', async () => {
    const { orgId, first } = await team('usage-levels');
    await owner.tdb.pool.query(`UPDATE org_plans SET limits = $2 WHERE org_id = $1`, [
      orgId,
      JSON.stringify({ runs_per_month: 5, workflows: 2 }),
    ]);
    await workflow(first, 'wf_level_a');
    await workflow(first, 'wf_level_b');
    for (const n of [1, 2, 3, 4]) await run(first, 'wf_level_a', `{"n": ${String(n)}}`);
    const u = OrgUsage.parse(JSON.parse((await get(ana, '/orgs/usage-levels/usage')).body));
    expect(usageLevel(line(u, 'runs').used, line(u, 'runs').limit)).toBe('warning');
    expect(usageLevel(line(u, 'workflows').used, line(u, 'workflows').limit)).toBe('over');
    expect(usageLevel(line(u, 'steps').used, line(u, 'steps').limit)).toBe('ok');
    expect(line(u, 'steps').limit).toBeNull();
  });

  it("REQ-755: the AI spend line is the operator key's spend against the plan's AI limit", async () => {
    const { orgId, first, second } = await team('usage-ai');
    await owner.tdb.pool.query(`UPDATE org_plans SET limits = $2 WHERE org_id = $1`, [
      orgId,
      JSON.stringify({ ai_spend_micros_per_month: 2_000_000 }),
    ]);
    await workflow(first, 'wf_ai_a');
    await workflow(second, 'wf_ai_b');
    const book = (ws: string, wf: string, micros: number, operator: boolean) =>
      owner.tdb.pool.query(
        `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt,
           call_no, node_id, model_requested, model_returned, prompt_tokens, completion_tokens,
           cost_micros, cost_source, operator_key)
         VALUES ($1, $2, $3, 1, 1, 1, 'ai', 'm', 'm', 1, 1, $4, 'provider', $5)`,
        [ws, wf, `run_${randomUUID()}`, micros, operator],
      );
    await book(first, 'wf_ai_a', 1_500_000, true);
    // The org's own key: its own bill, not what the plan caps (D-2261).
    await book(second, 'wf_ai_b', 9_000_000, false);
    const u = OrgUsage.parse(JSON.parse((await get(ana, '/orgs/usage-ai/usage')).body));
    const ai = line(u, 'ai_spend_micros');
    expect([ai.used, ai.limit]).toEqual([1_500_000, 2_000_000]);
    expect(ai.by_workspace.find((w) => w.workspace_id === first)?.used).toBe(1_500_000);
    expect(ai.by_workspace.find((w) => w.workspace_id === second)?.used).toBe(0);
    expect(usageLevel(ai.used, ai.limit)).toBe('ok');
  });

  it('REQ-755: storage grows with what a workspace stores', async () => {
    const { first } = await team('usage-storage');
    await workflow(first, 'wf_store');
    const before = line(
      OrgUsage.parse(JSON.parse((await get(ana, '/orgs/usage-storage/usage')).body)),
      'storage_bytes',
    );
    await run(first, 'wf_store', JSON.stringify({ note: 'x'.repeat(500) }));
    const after = line(
      OrgUsage.parse(JSON.parse((await get(ana, '/orgs/usage-storage/usage')).body)),
      'storage_bytes',
    );
    expect(after.used - before.used).toBeGreaterThan(500);
    expect(after.by_workspace.find((w) => w.workspace_id === first)?.used).toBe(after.used);
  });

  it('REQ-755: a usage read past its timeout answers 503 database_busy with Retry-After 30', async () => {
    await team('usage-slow');
    const blocker = await owner.tdb.pool.connect();
    try {
      // A table the storage measure reads, held so the read waits until the pool's lock timeout.
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE workflow_samples IN ACCESS EXCLUSIVE MODE');
      const res = await get(ana, '/orgs/usage-slow/usage');
      expect(res.statusCode, res.body).toBe(503);
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_busy');
      expect(res.headers['retry-after']).toBe('30');
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const after = await get(ana, '/orgs/usage-slow/usage');
    expect(after.statusCode, after.body).toBe(200);
  }, 20_000);

  it("REQ-755: a plain member is refused, a non-member and another org's slug read as missing", async () => {
    await team('usage-roles');
    expect((await get(mo, '/orgs/usage-roles/usage')).statusCode).toBe(403);
    const missing = await get(stranger, '/orgs/usage-roles/usage');
    expect(missing.statusCode).toBe(404);
    expect(JSON.parse(missing.body)).toMatchObject({ error: { code: 'not_found' } });
    expect((await get(ana, '/orgs/no-such-org/usage')).statusCode).toBe(404);
    const anon = await h.app.inject({ method: 'GET', url: '/orgs/usage-roles/usage' });
    expect(anon.statusCode).toBe(401);
  });
});
