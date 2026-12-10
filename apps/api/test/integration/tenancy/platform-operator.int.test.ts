import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WORKSPACE_HEADER } from '@relay/contract';
import { createApiKeyRepository, createSessionRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-780 on a multi-mode api logged in as relay_api, so every operator read and write goes
// through the definer functions and the org policies still hold for tenants.
const B = 'ws_op_b';
const ORG_B = 'org_op_b';
const OPERATOR = 'usr_operator_1';
const JSON_TYPE = { 'content-type': 'application/json' };
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_OPERATOR_USER_IDS: OPERATOR,
};
let owner: ApiHarness;
let h: ApiHarness;
let seq = 0;

async function key(workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(owner.db, { workspaceId }).create({
    id: `key_op${String(++seq).padStart(5, '0')}`,
    name: 'op',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write', 'runs:write'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

async function session(userId: string, workspaceId: string | null) {
  await owner.db
    .insertInto('users')
    .values({ id: userId, email: `${userId}@example.com` })
    .onConflict((oc) => oc.doNothing())
    .execute();
  if (workspaceId !== null) {
    await owner.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: workspaceId, user_id: userId, role: 'owner' })
      .execute();
  }
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId,
    method: 'local',
    expiresAt: new Date(Date.now() + 600_000),
    userAgent: null,
  });
  const [cookie] = sessionCookie(minted.token, 600).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  return { cookie, 'x-relay-csrf': '1' };
}

async function published(headers: Record<string, string>, trigger: object): Promise<string> {
  const made = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({
      id: `op_flow_${String(++seq)}`,
      name: 'op_flow',
      trigger,
      entry: 'done',
      limits: { max_steps: 5 },
      nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
    }),
  });
  expect(made.statusCode, made.body).toBe(201);
  const id = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
  const pub = await h.app.inject({ method: 'POST', url: `/workflows/${id}/publish`, headers });
  expect(pub.statusCode, pub.body).toBe(200);
  return id;
}

const manual = (headers: Record<string, string>, workflow: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });

const op = (
  headers: Record<string, string>,
  method: 'GET' | 'PUT' | 'POST',
  url: string,
  body?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, ...JSON_TYPE },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

const auditInB = async (action: string) =>
  (
    await owner.tdb.pool.query<{ actor_id: string }>(
      `SELECT actor_id FROM audit_events WHERE workspace_id = $1 AND action = $2`,
      [B, action],
    )
  ).rows;

describe('platform operator (REQ-780)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: ENV });
    await owner.db.insertInto('organizations').values({ id: ORG_B, name: 'B' }).execute();
    await owner.db.insertInto('workspaces').values({ id: B, org_id: ORG_B, name: 'B' }).execute();
    await owner.tdb.pool.query(
      `INSERT INTO org_plans (org_id, plan_key, limits) VALUES ($1, 'free', '{"workflows": 10}')`,
      [ORG_B],
    );
    const login = `relay_op_${randomBytes(5).toString('hex')}`;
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
      env: { ...ENV, DATABASE_URL: url.toString() },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it('REQ-780: an operator session lists every org with plan, usage and state; tenants and keys see no operator surface', async () => {
    const operator = await session(OPERATOR, null);
    const list = await op(operator, 'GET', '/operator/orgs?limit=1');
    expect(list.statusCode, list.body).toBe(200);
    const page = z
      .object({ orgs: z.array(z.object({ id: z.string() })), next_cursor: z.string().nullable() })
      .parse(JSON.parse(list.body));
    expect(page.orgs.map((o) => o.id)).toEqual(['org_default']);
    const next = await op(operator, 'GET', `/operator/orgs?cursor=${String(page.next_cursor)}`);
    expect(JSON.parse(next.body)).toMatchObject({
      orgs: [{ id: ORG_B, plan_key: 'free', suspended: false, workspaces: 1 }],
      next_cursor: null,
    });

    const member = await session(`usr_${randomUUID()}`, B);
    const asMember = await op({ ...member, [WORKSPACE_HEADER]: B }, 'GET', '/operator/orgs');
    expect(asMember.statusCode).toBe(404);
    expect((await op(await key(B), 'GET', '/operator/orgs')).statusCode).toBe(404);
    expect((await op({}, 'GET', '/operator/orgs')).statusCode).toBe(401);
  });

  it("REQ-780: the operator's org view holds counts and limits, never a workflow, run or member", async () => {
    const b = await key(B);
    const wf = await published(b, { type: 'manual' });
    expect((await manual(b, wf)).statusCode).toBe(202);
    const operator = await session(OPERATOR, null);
    const got = await op(operator, 'GET', `/operator/orgs/${ORG_B}`);
    expect(got.statusCode, got.body).toBe(200);
    expect(
      Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(got.body))).sort(),
    ).toEqual(
      [
        'created_at',
        'effective_limits',
        'id',
        'limits_override',
        'members',
        'name',
        'plan_key',
        'plan_limits',
        'suspended',
        'suspended_at',
        'suspended_reason',
        'usage',
        'workspaces',
      ].sort(),
    );
    expect(got.body).not.toContain(wf);
    expect((await op(operator, 'GET', '/operator/orgs/org_nope')).statusCode).toBe(404);
  });

  it("REQ-780: a suspended org's triggers and webhooks are refused while another org's still start, until it's unsuspended; both changes are audited in the org", async () => {
    const a = await key(DEFAULT_WORKSPACE_ID);
    const b = await key(B);
    const inA = await published(a, { type: 'manual' });
    const inB = await published(b, { type: 'manual' });
    const hookB = await published(b, { type: 'webhook', secret: 'whsec_operator_test_1234' });
    const operator = await session(OPERATOR, null);

    const suspended = await op(operator, 'POST', `/operator/orgs/${ORG_B}/suspend`, {
      reason: 'abuse report',
    });
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect(JSON.parse(suspended.body)).toMatchObject({
      suspended: true,
      suspended_reason: 'abuse report',
    });
    const refused = await manual(b, inB);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.body).toContain('suspended');
    const hook = await h.app.inject({
      method: 'POST',
      url: `/hooks/${hookB}`,
      headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_operator_test_1234' },
      payload: '{}',
    });
    expect(hook.statusCode, hook.body).toBe(403);
    expect((await manual(a, inA)).statusCode).toBe(202);
    expect(await auditInB('org_suspended')).toEqual([{ actor_id: OPERATOR }]);

    const lifted = await op(operator, 'POST', `/operator/orgs/${ORG_B}/unsuspend`);
    expect(JSON.parse(lifted.body)).toMatchObject({ suspended: false, suspended_at: null });
    expect((await manual(b, inB)).statusCode).toBe(202);
    expect(await auditInB('org_unsuspended')).toEqual([{ actor_id: OPERATOR }]);
  });

  it("REQ-780: a limits override lays over the org's plan and is audited; a change without the CSRF header is refused", async () => {
    const operator = await session(OPERATOR, null);
    const noCsrf = await op({ cookie: operator.cookie }, 'PUT', `/operator/orgs/${ORG_B}/limits`, {
      limits: { workflows: 50 },
    });
    expect(noCsrf.statusCode).toBe(403);
    const set = await op(operator, 'PUT', `/operator/orgs/${ORG_B}/limits`, {
      limits: { workflows: 50, members: null },
    });
    expect(set.statusCode, set.body).toBe(200);
    expect(JSON.parse(set.body)).toMatchObject({
      plan_limits: { workflows: 10 },
      limits_override: { workflows: 50, members: null },
      effective_limits: { workflows: 50, members: null, runs_per_month: null },
    });
    expect(await auditInB('org_limits_overridden')).toEqual([{ actor_id: OPERATOR }]);
    const bad = await op(operator, 'PUT', `/operator/orgs/${ORG_B}/limits`, {
      limits: { workflows: -1 },
    });
    expect(bad.statusCode).toBe(400);
    const cleared = await op(operator, 'PUT', `/operator/orgs/${ORG_B}/limits`, { limits: null });
    expect(JSON.parse(cleared.body)).toMatchObject({ limits_override: null });
  });
});
