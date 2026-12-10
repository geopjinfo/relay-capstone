import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WORKSPACE_HEADER } from '@relay/contract';
import { createApiKeyRepository, createSessionRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-781 on a multi-mode api logged in as relay_api: grants are written under the org policy,
// and the operator's reads run as each workspace of the org.
const ORG = 'org_sa';
const B1 = 'ws_sa_1';
const B2 = 'ws_sa_2';
const OPERATOR = 'usr_sa_operator';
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
const runIn: Record<string, string> = {};
const flowIn: Record<string, string> = {};
let flowInDefault = '';

async function key(workspaceId: string) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(owner.db, { workspaceId }).create({
    id: `key_sa${String(++seq).padStart(5, '0')}`,
    name: 'sa',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write', 'runs:write', 'runs:read'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

/** A session; with a workspace, its member there and, when given, in the org with `orgRole`. */
async function session(
  userId: string,
  workspaceId: string | null,
  orgRole?: 'owner' | 'admin' | 'member',
) {
  await owner.db
    .insertInto('users')
    .values({ id: userId, email: `${userId}@example.com` })
    .onConflict((oc) => oc.doNothing())
    .execute();
  if (workspaceId !== null) {
    await owner.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: workspaceId, user_id: userId, role: 'admin' })
      .execute();
  }
  if (orgRole !== undefined) {
    await owner.db
      .insertInto('org_memberships')
      .values({ org_id: ORG, user_id: userId, role: orgRole })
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
  const headers: Record<string, string> = { cookie, 'x-relay-csrf': '1' };
  if (workspaceId !== null) headers[WORKSPACE_HEADER] = workspaceId;
  return headers;
}

async function seed(workspaceId: string): Promise<{ workflow: string; run: string }> {
  const headers = await key(workspaceId);
  const made = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({
      id: `sa_flow_${String(++seq)}`,
      name: `sa_flow_${workspaceId}`,
      trigger: { type: 'manual' },
      entry: 'done',
      limits: { max_steps: 5 },
      nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
    }),
  });
  expect(made.statusCode, made.body).toBe(201);
  const workflow = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
  const pub = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/publish`,
    headers,
  });
  expect(pub.statusCode, pub.body).toBe(200);
  const run = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ input: { customer_note: 'input-only-in-tenant' } }),
  });
  expect(run.statusCode, run.body).toBe(202);
  return { workflow, run: z.object({ run_id: z.string() }).parse(JSON.parse(run.body)).run_id };
}

const req = (
  headers: Record<string, string>,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
) =>
  h.app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, ...JSON_TYPE },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

const grantId = (body: string) => z.object({ id: z.string() }).parse(JSON.parse(body)).id;

/** Ends every grant of the org, so each test starts with none. */
const clearGrants = () =>
  owner.tdb.pool.query(
    `UPDATE support_grants SET revoked_at = now(), revoked_by = 'test'
      WHERE org_id = $1 AND revoked_at IS NULL`,
    [ORG],
  );

const reads = async () =>
  (
    await owner.tdb.pool.query<{ workspace_id: string; actor_id: string; summary: unknown }>(
      `SELECT workspace_id, actor_id, summary FROM audit_events
        WHERE action = 'support_read' ORDER BY id`,
    )
  ).rows;

describe('support access (REQ-781)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: ENV });
    await owner.db.insertInto('organizations').values({ id: ORG, name: 'SA' }).execute();
    await owner.db
      .insertInto('workspaces')
      .values([
        { id: B1, org_id: ORG, name: 'SA 1' },
        { id: B2, org_id: ORG, name: 'SA 2' },
      ])
      .execute();
    const login = `relay_sa_${randomBytes(5).toString('hex')}`;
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
    for (const ws of [B1, B2]) {
      const s = await seed(ws);
      runIn[ws] = s.run;
      flowIn[ws] = s.workflow;
    }
    flowInDefault = (await seed(DEFAULT_WORKSPACE_ID)).workflow;
    // A finished step whose output and upstream error body are tenant payload.
    await owner.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, error,
                          finished_at, workspace_id)
       VALUES ($1, 1, 'done', 'notify', 'failed', '{"payload":"output-only-in-tenant"}',
               '{"code":"upstream_http","message":"bad gateway","status":502,"body":{"x":"body-only-in-tenant"}}',
               now(), $2),
              ($1, 2, 'done', 'notify', 'failed', NULL,
               jsonb_build_object('code', 'upstream_http', 'message', repeat('m', 300) || 'tail-only-in-tenant'),
               now(), $2)`,
      [runIn[B1], B1],
    );
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it('REQ-781: an org owner or admin grants, lists and revokes support access; a workspace admin outside the org admins and an API key are refused', async () => {
    await clearGrants();
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    const granted = await req(orgOwner, 'POST', '/support-access', { hours: 24 });
    expect(granted.statusCode, granted.body).toBe(201);
    const id = grantId(granted.body);
    const expires = Date.parse(
      z.object({ expires_at: z.string() }).parse(JSON.parse(granted.body)).expires_at,
    );
    expect(expires - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect((await req(orgOwner, 'POST', '/support-access', { hours: 169 })).statusCode).toBe(400);

    // An org admin in the other workspace sees the same org's grant.
    const orgAdmin = await session(`usr_${randomUUID()}`, B2, 'admin');
    const listed = await req(orgAdmin, 'GET', '/support-access');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({ grants: [{ id }] });

    const wsAdmin = await session(`usr_${randomUUID()}`, B1, 'member');
    expect((await req(wsAdmin, 'GET', '/support-access')).statusCode).toBe(403);
    expect((await req(wsAdmin, 'POST', '/support-access', { hours: 1 })).statusCode).toBe(403);
    expect((await req(await key(B1), 'GET', '/support-access')).statusCode).toBe(403);

    const revoked = await req(orgAdmin, 'POST', `/support-access/${id}/revoke`);
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(JSON.parse((await req(orgOwner, 'GET', '/support-access')).body)).toEqual({
      grants: [],
    });
    expect((await req(orgAdmin, 'POST', `/support-access/${id}/revoke`)).statusCode).toBe(404);
    const audit = await owner.tdb.pool.query<{ workspace_id: string; action: string }>(
      `SELECT workspace_id, action FROM audit_events WHERE target_id = $1 ORDER BY id`,
      [id],
    );
    expect(audit.rows).toEqual([
      { workspace_id: B1, action: 'support_access_granted' },
      { workspace_id: B2, action: 'support_access_revoked' },
    ]);
  });

  it("REQ-781: under an active grant the operator reads the org's workflows, runs and a run's steps as metadata only, and nothing of another org", async () => {
    await clearGrants();
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    expect((await req(orgOwner, 'POST', '/support-access', { hours: 2 })).statusCode).toBe(201);
    const operator = await session(OPERATOR, null);

    const wfs = await req(operator, 'GET', `/operator/orgs/${ORG}/support/workflows`);
    expect(wfs.statusCode, wfs.body).toBe(200);
    const workflows = z
      .object({ workflows: z.array(z.object({ id: z.string(), workspace_id: z.string() })) })
      .parse(JSON.parse(wfs.body)).workflows;
    expect(workflows.map((w) => [w.workspace_id, w.id]).sort()).toEqual(
      [
        [B1, flowIn[B1]],
        [B2, flowIn[B2]],
      ].sort(),
    );
    expect(wfs.body).not.toContain(flowInDefault);
    expect(wfs.body).not.toContain('"definition"');

    const runs = await req(operator, 'GET', `/operator/orgs/${ORG}/support/runs`);
    expect(runs.statusCode, runs.body).toBe(200);
    expect(
      z
        .object({ runs: z.array(z.object({ id: z.string() })) })
        .parse(JSON.parse(runs.body))
        .runs.map((r) => r.id)
        .sort(),
    ).toEqual([runIn[B1], runIn[B2]].sort());
    expect(runs.body).not.toContain('input-only-in-tenant');

    const one = await req(
      operator,
      'GET',
      `/operator/orgs/${ORG}/support/workspaces/${B1}/runs/${String(runIn[B1])}`,
    );
    expect(one.statusCode, one.body).toBe(200);
    expect(JSON.parse(one.body)).toMatchObject({
      run: { id: runIn[B1], workspace_id: B1, status: 'queued', trigger_type: 'manual' },
      steps: [
        {
          step_seq: 1,
          node_id: 'done',
          status: 'failed',
          error: { code: 'upstream_http', message: 'bad gateway' },
        },
        // A long upstream message is cut to its first 200 characters (D-2194).
        { step_seq: 2, error: { code: 'upstream_http', message: 'm'.repeat(200) } },
      ],
    });
    for (const payload of [
      'input-only-in-tenant',
      'output-only-in-tenant',
      'body-only-in-tenant',
      'tail-only-in-tenant',
    ]) {
      expect(one.body).not.toContain(payload);
    }
    // The run lives in B1: asking for it in B2 finds nothing there.
    expect(
      (
        await req(
          operator,
          'GET',
          `/operator/orgs/${ORG}/support/workspaces/${B2}/runs/${String(runIn[B1])}`,
        )
      ).statusCode,
    ).toBe(404);
  });

  it("REQ-781: with no grant, an expired or revoked one, or outside the granted org, the operator's reads are 404, as they are to anyone but the operator", async () => {
    await clearGrants();
    const operator = await session(OPERATOR, null);
    const urls = [
      `/operator/orgs/${ORG}/support/workflows`,
      `/operator/orgs/${ORG}/support/runs`,
      `/operator/orgs/${ORG}/support/workspaces/${B1}/runs/${String(runIn[B1])}`,
    ];
    for (const url of urls) expect((await req(operator, 'GET', url)).statusCode, url).toBe(404);

    await owner.tdb.pool.query(
      `INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
       VALUES ('sgr_expired', $1, 'usr_x', now() - interval '2 hours', now() - interval '1 hour')`,
      [ORG],
    );
    for (const url of urls) expect((await req(operator, 'GET', url)).statusCode, url).toBe(404);

    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    const id = grantId((await req(orgOwner, 'POST', '/support-access', { hours: 1 })).body);
    expect((await req(operator, 'GET', urls[0] ?? '')).statusCode).toBe(200);
    // The grant covers this org only: the default org and a workspace outside it stay closed.
    expect(
      (await req(operator, 'GET', '/operator/orgs/org_default/support/workflows')).statusCode,
    ).toBe(404);
    expect(
      (
        await req(
          operator,
          'GET',
          `/operator/orgs/${ORG}/support/workspaces/${DEFAULT_WORKSPACE_ID}/runs/${String(runIn[B1])}`,
        )
      ).statusCode,
    ).toBe(404);
    expect((await req(orgOwner, 'GET', urls[0] ?? '')).statusCode).toBe(404);
    expect((await req(await key(B1), 'GET', urls[0] ?? '')).statusCode).toBe(404);

    expect((await req(orgOwner, 'POST', `/support-access/${id}/revoke`)).statusCode).toBe(200);
    for (const url of urls) expect((await req(operator, 'GET', url)).statusCode, url).toBe(404);
  });

  it('REQ-781: every read writes an audit row in each workspace it read, in the same transaction, and a revoke stops the next read', async () => {
    await clearGrants();
    const orgOwner = await session(`usr_${randomUUID()}`, B2, 'owner');
    const id = grantId((await req(orgOwner, 'POST', '/support-access', { hours: 1 })).body);
    const operator = await session(OPERATOR, null);
    const before = (await reads()).length;

    expect((await req(operator, 'GET', `/operator/orgs/${ORG}/support/runs`)).statusCode).toBe(200);
    const listRows = (await reads()).slice(before);
    expect(listRows.map((r) => r.workspace_id).sort()).toEqual([B1, B2]);
    for (const row of listRows) {
      expect(row).toMatchObject({
        actor_id: OPERATOR,
        summary: { operator: true, grant_id: id, read: 'runs' },
      });
    }

    const path = `/operator/orgs/${ORG}/support/workspaces/${B2}/runs/${String(runIn[B2])}`;
    expect((await req(operator, 'GET', path)).statusCode).toBe(200);
    expect((await reads()).slice(before + 2)).toMatchObject([
      { workspace_id: B2, summary: { read: 'run', grant_id: id } },
    ]);
    // A miss read nothing, so it leaves no row.
    const missing = `/operator/orgs/${ORG}/support/workspaces/${B2}/runs/run_missing`;
    expect((await req(operator, 'GET', missing)).statusCode).toBe(404);
    expect(await reads()).toHaveLength(before + 3);

    expect((await req(orgOwner, 'POST', `/support-access/${id}/revoke`)).statusCode).toBe(200);
    expect((await req(operator, 'GET', path)).statusCode).toBe(404);
    expect(await reads()).toHaveLength(before + 3);
  });

  const activeGrant = async (headers: Record<string, string>, orgId: string) => {
    const res = await req(headers, 'GET', `/operator/orgs/${orgId}`);
    expect(res.statusCode, res.body).toBe(200);
    return z.object({ active_grant: z.unknown() }).parse(JSON.parse(res.body)).active_grant;
  };

  it("REQ-781: the operator's org detail shows the active grant's id, granter, scope and times, and no token", async () => {
    await clearGrants();
    const ownerId = `usr_${randomUUID()}`;
    const orgOwner = await session(ownerId, B1, 'owner');
    const granted = await req(orgOwner, 'POST', '/support-access', { hours: 3 });
    expect(granted.statusCode, granted.body).toBe(201);
    const made = z
      .object({ id: z.string(), created_at: z.string(), expires_at: z.string() })
      .parse(JSON.parse(granted.body));
    const operator = await session(OPERATOR, null);
    const res = await req(operator, 'GET', `/operator/orgs/${ORG}`);
    expect(res.statusCode, res.body).toBe(200);
    const body = z
      .object({ id: z.string(), active_grant: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(res.body));
    expect(body.id).toBe(ORG);
    expect(body.active_grant).toEqual({
      id: made.id,
      granted_by: ownerId,
      scope: 'org_read_only',
      created_at: made.created_at,
      expires_at: made.expires_at,
    });
    expect(res.body).not.toMatch(/token|secret|revoked/i);
    // The list stays a summary: no grant per row.
    const list = await req(operator, 'GET', '/operator/orgs');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.body).not.toContain('active_grant');
  });

  it("REQ-781: an expired or revoked grant shows as null on the operator's org detail", async () => {
    await clearGrants();
    const operator = await session(OPERATOR, null);
    expect(await activeGrant(operator, ORG)).toBeNull();
    await owner.tdb.pool.query(
      `INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
       VALUES ('sgr_detail-expired', $1, 'usr_x', now() - interval '3 hours', now() - interval '1 hour')`,
      [ORG],
    );
    expect(await activeGrant(operator, ORG)).toBeNull();
    const orgOwner = await session(`usr_${randomUUID()}`, B2, 'owner');
    const id = grantId((await req(orgOwner, 'POST', '/support-access', { hours: 1 })).body);
    expect(await activeGrant(operator, ORG)).toMatchObject({ id });
    expect((await req(orgOwner, 'POST', `/support-access/${id}/revoke`)).statusCode).toBe(200);
    expect(await activeGrant(operator, ORG)).toBeNull();
  });

  it("REQ-781: one org's grant never shows on another org's detail", async () => {
    await clearGrants();
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    const id = grantId((await req(orgOwner, 'POST', '/support-access', { hours: 1 })).body);
    const operator = await session(OPERATOR, null);
    expect(await activeGrant(operator, ORG)).toMatchObject({ id });
    expect(await activeGrant(operator, 'org_default')).toBeNull();
    const other = await req(operator, 'GET', '/operator/orgs/org_default');
    expect(other.body).not.toContain(id);
  });

  it("REQ-781: anyone but the operator gets 404 for an org detail, even the org's owner while its grant is active", async () => {
    await clearGrants();
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    expect((await req(orgOwner, 'POST', '/support-access', { hours: 1 })).statusCode).toBe(201);
    for (const headers of [orgOwner, await key(B1)]) {
      const res = await req(headers, 'GET', `/operator/orgs/${ORG}`);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.body).not.toContain('active_grant');
    }
  });
});
