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

  // Its own org, so the history holds exactly the grants a test puts there.
  const HIST = 'org_sa_hist';
  const history = (headers: Record<string, string>, orgId: string, query = '') =>
    req(headers, 'GET', `/operator/orgs/${orgId}/support/grants${query}`);
  const historyItem = z.strictObject({
    id: z.string(),
    granted_by: z.string(),
    scope: z.literal('org_read_only'),
    created_at: z.string(),
    expires_at: z.string(),
    revoked_at: z.string().nullable(),
    state: z.enum(['active', 'expired', 'revoked']),
  });
  const pageOf = (body: string) =>
    z
      .strictObject({ grants: z.array(historyItem), next_cursor: z.string().nullable() })
      .parse(JSON.parse(body));
  const historyOf = (body: string) => pageOf(body).grants;

  it("REQ-781: the operator reads an org's grant history newest first, each with its state, and no secret or audit row", async () => {
    await owner.db.insertInto('organizations').values({ id: HIST, name: 'SA hist' }).execute();
    await owner.tdb.pool.query(
      `INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at) VALUES
         ('sgr_hist-expired', $1, 'usr_a', now() - interval '3 days', now() - interval '2 days'),
         ('sgr_hist-active', $1, 'usr_c', now() - interval '1 hour', now() + interval '2 hours')`,
      [HIST],
    );
    await owner.tdb.pool.query(
      `INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at, revoked_at, revoked_by)
       VALUES ('sgr_hist-revoked', $1, 'usr_b', now() - interval '2 days', now() + interval '1 day',
               now() - interval '1 day', 'usr_revoker')`,
      [HIST],
    );
    const operator = await session(OPERATOR, null);
    const before = (await reads()).length;
    const res = await history(operator, HIST);
    expect(res.statusCode, res.body).toBe(200);
    const grants = historyOf(res.body);
    expect(grants.map((g) => [g.id, g.granted_by, g.state])).toEqual([
      ['sgr_hist-active', 'usr_c', 'active'],
      ['sgr_hist-revoked', 'usr_b', 'revoked'],
      ['sgr_hist-expired', 'usr_a', 'expired'],
    ]);
    expect(grants[0]?.revoked_at).toBeNull();
    expect(Date.parse(grants[1]?.revoked_at ?? '')).toBeLessThan(Date.now());
    expect(res.body).not.toMatch(/token|secret|usr_revoker/i);
    expect(await reads()).toHaveLength(before);

    const one = await history(operator, HIST, '?limit=1');
    expect(one.statusCode, one.body).toBe(200);
    expect(historyOf(one.body).map((g) => g.id)).toEqual(['sgr_hist-active']);
    for (const bad of ['?limit=0', '?limit=101', '?limit=x', '?cursor=org_x']) {
      expect((await history(operator, HIST, bad)).statusCode, bad).toBe(400);
    }
    // Another org's history holds none of these.
    expect((await history(operator, 'org_default')).body).not.toContain('sgr_hist');
  });

  it("REQ-781: the operator pages an org's grant history by cursor in order with no gap or repeat, and a bad cursor is 400", async () => {
    const PAGED = 'org_sa_paged';
    await owner.db.insertInto('organizations').values({ id: PAGED, name: 'SA paged' }).execute();
    await owner.tdb.pool.query(
      `INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
         SELECT 'sgr_paged-' || lpad(i::text, 3, '0'), $1, 'usr_p',
                now() - interval '3 days' + i * interval '1 second', now() - interval '2 days'
           FROM generate_series(1, 120) i`,
      [PAGED],
    );
    const operator = await session(OPERATOR, null);
    const ids: string[] = [];
    const cursors: (string | null)[] = [];
    let query = '?limit=100';
    for (;;) {
      const res = await history(operator, PAGED, query);
      expect(res.statusCode, res.body).toBe(200);
      const page = pageOf(res.body);
      ids.push(...page.grants.map((g) => g.id));
      cursors.push(page.next_cursor);
      if (page.next_cursor === null || cursors.length > 3) break;
      query = `?limit=100&cursor=${page.next_cursor}`;
    }
    const want = Array.from(
      { length: 120 },
      (_, i) => `sgr_paged-${String(120 - i).padStart(3, '0')}`,
    );
    expect(ids).toEqual(want);
    expect(cursors).toEqual(['sgr_paged-021', null]);
    // Another org's grant, an unknown grant or a malformed cursor can't place a page.
    await owner.tdb.pool.query(
      // Already expired, so no other test sees an active grant on the default org.
      `INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
         VALUES ('sgr_paged-other', 'org_default', 'usr_o', now() - interval '2 days',
                 now() - interval '1 day')`,
    );
    for (const bad of [
      '?cursor=sgr_paged-other',
      '?cursor=sgr_none',
      '?cursor=sgr_',
      '?cursor=x',
    ]) {
      const res = await history(operator, PAGED, bad);
      expect(res.statusCode, `${bad} ${res.body}`).toBe(400);
      expect(res.body).not.toContain('sgr_paged-0');
    }
    expect((await history(operator, 'org_sa_missing', '?cursor=sgr_paged-001')).statusCode).toBe(
      404,
    );
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    expect((await history(orgOwner, PAGED, '?cursor=sgr_paged-001')).statusCode).toBe(404);
  });

  it('REQ-781: the grant history is 404 for an unknown org and for anyone but the operator', async () => {
    const operator = await session(OPERATOR, null);
    const missing = await history(operator, 'org_sa_missing');
    expect(missing.statusCode, missing.body).toBe(404);
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    for (const headers of [orgOwner, await key(B1)]) {
      const res = await history(headers, ORG);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.body).not.toContain('granted_by');
    }
  });

  it('REQ-781: the org list marks support_active only on an org with an unexpired, unrevoked grant', async () => {
    await clearGrants();
    const operator = await session(OPERATOR, null);
    const active = async () => {
      const res = await req(operator, 'GET', '/operator/orgs?limit=200');
      expect(res.statusCode, res.body).toBe(200);
      const orgs = z
        .object({ orgs: z.array(z.object({ id: z.string(), support_active: z.boolean() })) })
        .parse(JSON.parse(res.body)).orgs;
      return orgs.filter((o) => o.support_active).map((o) => o.id);
    };
    // org_sa_hist's active grant comes from the history test above; org_sa has none now.
    await owner.tdb.pool.query(
      `UPDATE support_grants SET revoked_at = now(), revoked_by = 'test'
        WHERE org_id = $1 AND revoked_at IS NULL`,
      [HIST],
    );
    expect(await active()).toEqual([]);
    const orgOwner = await session(`usr_${randomUUID()}`, B1, 'owner');
    const id = grantId((await req(orgOwner, 'POST', '/support-access', { hours: 1 })).body);
    expect(await active()).toEqual([ORG]);
    expect((await req(orgOwner, 'POST', `/support-access/${id}/revoke`)).statusCode).toBe(200);
    expect(await active()).toEqual([]);
  });
});
