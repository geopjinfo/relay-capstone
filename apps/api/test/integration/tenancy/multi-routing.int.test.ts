import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WORKSPACE_HEADER } from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { base32Decode } from '../../support/base32.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// Two workspaces on one multi-mode api: ws_default (A) and ws_tb (B), in their own orgs.
const B = 'ws_tb';
let h: ApiHarness;
let seq = 0;

async function key(workspaceId: string, scopes: string[]) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(h.db, { workspaceId }).create({
    id: `key_mt${String(++seq).padStart(5, '0')}`,
    name: 'multi',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes,
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

async function member(workspaceId: string) {
  const id = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id, email: `${id}@example.com` })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: workspaceId, user_id: id, role: 'admin' })
    .execute();
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  const [cookie] = sessionCookie(minted.token, 60).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  return { cookie, 'x-relay-csrf': '1' };
}

const definition = (id: string) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'done',
  limits: { max_steps: 5 },
  nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
});

/** Creates a draft and returns the id the server picked for it (multi mode, REQ-705). */
async function create(headers: Record<string, string>, body: unknown): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
  expect(res.statusCode, res.body).toBe(201);
  return z.object({ id: z.string() }).parse(JSON.parse(res.body)).id;
}

describe('multi mode tenant routing (REQ-710)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TENANCY: 'multi',
        RELAY_DEMO_TOKEN: '',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_SAMPLE_CAPTURE: 'true',
      },
    });
    await h.db.insertInto('organizations').values({ id: 'org_tb', name: 'B' }).execute();
    await h.db.insertInto('workspaces').values({ id: B, org_id: 'org_tb', name: 'B' }).execute();
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it("REQ-710: an API key acts in its own workspace and another tenant's workflow is a 404", async () => {
    const a = await key(DEFAULT_WORKSPACE_ID, ['workflows:read', 'workflows:write']);
    const b = await key(B, ['workflows:read', 'workflows:write']);
    const id = await create(b, definition('wf_tenant_b_only'));
    const fromB = await h.app.inject({ url: `/workflows/${id}`, headers: b });
    expect(fromB.statusCode).toBe(200);
    const fromA = await h.app.inject({ url: `/workflows/${id}`, headers: a });
    expect(fromA.statusCode).toBe(404);
    const listA = await h.app.inject({ url: '/workflows', headers: a });
    expect(listA.statusCode).toBe(200);
    expect(listA.body).not.toContain(id);
  });

  it('REQ-710: password login works in multi mode before any workspace is named (D-2007)', async () => {
    const password = 'correct horse battery staple';
    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const email = `multi${String(++seq)}@example.com`;
    const made = await admin.create({
      email,
      displayName: null,
      password,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'owner',
    });
    if (!made.ok) throw new Error(made.error.message);
    const secret = base32Decode(made.value.totpSecretBase32);
    const res = await h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'x-relay-csrf': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        email,
        password,
        code: totpAt(secret, Math.floor(Date.now() / 30_000)),
      }),
    });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('REQ-710: a session names its workspace per request; a workspace it is not a member of is a 404', async () => {
    const inB = await member(B);
    const missing = await h.app.inject({ url: '/workflows', headers: inB });
    expect(missing.statusCode).toBe(400);
    expect(missing.body).toContain(WORKSPACE_HEADER);
    const own = await h.app.inject({
      url: '/workflows',
      headers: { ...inB, [WORKSPACE_HEADER]: B },
    });
    expect(own.statusCode).toBe(200);
    const other = await h.app.inject({
      url: '/workflows',
      headers: { ...inB, [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID },
    });
    expect(other.statusCode).toBe(404);
    const junk = await h.app.inject({
      url: '/workflows',
      headers: { ...inB, [WORKSPACE_HEADER]: "ws_x' OR 1=1" },
    });
    expect(junk.statusCode).toBe(400);
  });

  it("REQ-713: a webhook finds its workflow's workspace with no session, and an unknown id is a 404", async () => {
    const b = await key(B, ['workflows:read', 'workflows:write']);
    const hooked = {
      ...definition('wf_tenant_b_hook'),
      trigger: { type: 'webhook', secret: 'b-hook-secret-0123456789' },
    };
    const id = await create(b, hooked);
    const published = await h.app.inject({
      method: 'POST',
      url: `/workflows/${id}/publish`,
      headers: b,
    });
    expect(published.statusCode, published.body).toBe(200);
    const fired = await h.app.inject({
      method: 'POST',
      url: `/hooks/${id}`,
      headers: { 'content-type': 'application/json', 'x-relay-secret': 'b-hook-secret-0123456789' },
      payload: '{}',
    });
    expect(fired.statusCode, fired.body).toBe(202);
    const runs = await h.db
      .selectFrom('runs')
      .select('workspace_id')
      .where('workflow_id', '=', id)
      .execute();
    expect(runs).toEqual([{ workspace_id: B }]);
    const unknown = await h.app.inject({
      method: 'POST',
      url: '/hooks/wf_nobody_has_this',
      headers: { 'content-type': 'application/json', 'x-relay-secret': 'x' },
      payload: '{}',
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('REQ-705: the server picks wf_<ulid> ids; the client id is a slug unique per workspace only', async () => {
    const a = await key(DEFAULT_WORKSPACE_ID, ['workflows:read', 'workflows:write']);
    const b = await key(B, ['workflows:read', 'workflows:write']);
    const inA = await create(a, definition('invoice_flow'));
    const inB = await create(b, definition('invoice_flow'));
    expect(inA).toMatch(/^wf_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(inB).toMatch(/^wf_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(inA).not.toBe(inB);
    const again = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...b, 'content-type': 'application/json' },
      payload: JSON.stringify(definition('invoice_flow')),
    });
    expect(again.statusCode).toBe(409);
    expect(again.body).toContain('workflow_already_exists');
    const rows = await h.db
      .selectFrom('workflows')
      .select(['id', 'slug', 'workspace_id'])
      .where('slug', '=', 'invoice_flow')
      .orderBy('workspace_id')
      .execute();
    expect(rows).toEqual([
      { id: inA, slug: 'invoice_flow', workspace_id: DEFAULT_WORKSPACE_ID },
      { id: inB, slug: 'invoice_flow', workspace_id: B },
    ]);
    const read = await h.app.inject({ url: `/workflows/${inB}`, headers: b });
    expect(
      z.object({ definition: z.object({ id: z.string() }) }).parse(JSON.parse(read.body)).definition
        .id,
    ).toBe(inB);
  });

  it("REQ-716: a workspace's runtime setting, read through the cache, never answers another workspace", async () => {
    const a = await key(DEFAULT_WORKSPACE_ID, ['settings:manage']);
    const b = await key(B, ['settings:manage']);
    const read = async (h2: Record<string, string>) =>
      z
        .object({ value: z.number(), source: z.string() })
        .parse(
          JSON.parse(
            (await h.app.inject({ url: '/settings/runtime/hook_workflow', headers: h2 })).body,
          ),
        );
    const beforeB = await read(b);
    const put = await h.app.inject({
      method: 'PUT',
      url: '/settings/runtime/hook_workflow',
      headers: { ...a, 'content-type': 'application/json' },
      payload: JSON.stringify({ version: 0, value: beforeB.value + 7 }),
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(await read(a)).toMatchObject({ value: beforeB.value + 7, source: 'workspace' });
    expect(await read(a)).toMatchObject({ value: beforeB.value + 7 });
    expect(await read(b)).toEqual(beforeB);
  });

  it("REQ-713: an invitation is accepted in its own workspace by someone who isn't a member yet", async () => {
    const admin = await member(B);
    const email = `invitee-${randomUUID()}@example.com`;
    const issued = await h.app.inject({
      method: 'POST',
      url: '/workspace/invites',
      headers: { ...admin, [WORKSPACE_HEADER]: B, 'content-type': 'application/json' },
      payload: JSON.stringify({ email, role: 'viewer' }),
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const token: unknown = issued.json<{ token: unknown }>().token;
    const userId = `usr_${randomUUID()}`;
    await h.db.insertInto('users').values({ id: userId, email }).execute();
    const minted = mintSessionToken();
    await createSessionRepository(h.db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: minted.tokenSha256,
      userId,
      method: 'oidc',
      verifiedEmail: email,
      expiresAt: new Date(Date.now() + 60_000),
      userAgent: null,
    });
    const [cookie] = sessionCookie(minted.token, 60).split(';');
    const accept = (t: unknown) =>
      h.app.inject({
        method: 'POST',
        url: '/workspace/invites/accept',
        headers: { cookie: cookie ?? '', 'x-relay-csrf': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ token: t }),
      });
    const real = String(token);
    const wrong = `${real.slice(0, -1)}${real.endsWith('A') ? 'B' : 'A'}`;
    expect((await accept(wrong)).statusCode).toBe(404);
    const accepted = await accept(token);
    expect(accepted.statusCode, accepted.body).toBe(201);
    const rows = await h.db
      .selectFrom('workspace_memberships')
      .select(['workspace_id', 'role'])
      .where('user_id', '=', userId)
      .execute();
    expect(rows).toEqual([{ workspace_id: B, role: 'viewer' }]);
  });
  it('REQ-713: a capture URL lands in its own workspace with no session, and an unknown token is a 404', async () => {
    const admin = {
      ...(await member(B)),
      [WORKSPACE_HEADER]: B,
      'content-type': 'application/json',
    };
    const created = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: admin,
      payload: JSON.stringify(definition('wf_tenant_b_capture')),
    });
    expect(created.statusCode, created.body).toBe(201);
    // Multi mode picks the workflow id itself (REQ-705), so use the one it answered.
    const workflowId = z.object({ id: z.string() }).parse(created.json()).id;
    const opened = await h.app.inject({
      method: 'POST',
      url: `/workflows/${workflowId}/sample-captures`,
      headers: admin,
      payload: JSON.stringify({ name: 'From B' }),
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const { path, id } = opened.json<{ path: string; id: string }>();
    const send = (url: string) =>
      h.app.inject({
        method: 'POST',
        url,
        remoteAddress: '192.0.2.71',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ order: 7 }),
      });
    const wrong = `${path.slice(0, -1)}${path.endsWith('A') ? 'B' : 'A'}`;
    const miss = await send(wrong);
    expect(miss.statusCode, miss.body).toBe(404);
    const sent = await send(path);
    expect(sent.statusCode, sent.body).toBe(202);
    const rows = await h.db
      .selectFrom('sample_captures')
      .select(['workspace_id'])
      .where('id', '=', id)
      .where('used_at', 'is not', null)
      .execute();
    expect(rows).toEqual([{ workspace_id: B }]);
  });
});
