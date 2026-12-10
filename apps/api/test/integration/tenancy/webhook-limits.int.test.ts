import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApiKeyRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-766: in multi mode the webhook path stays /hooks/{workflowId}; the generated id is the
// only thing naming the tenant, and the per-address and per-workflow limits hold across tenants.

const B = 'ws_hook_b';
const SECRET = 'hook-limits-secret-0123456789';
let h: ApiHarness;
let seq = 0;
let ipSeq = 0;
const nextIp = (): string => `198.51.100.${String((ipSeq += 1))}`;

async function key(workspaceId: string, scopes: string[]) {
  const minted = mintApiKey('test');
  await createApiKeyRepository(h.db, { workspaceId }).create({
    id: `key_hl${String(++seq).padStart(5, '0')}`,
    name: 'hook limits',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes,
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

/** A published webhook workflow in `workspaceId`; returns the id the server picked. */
async function hooked(workspaceId: string, slug: string): Promise<string> {
  const headers = await key(workspaceId, ['workflows:read', 'workflows:write']);
  const created = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify({
      id: slug,
      name: slug,
      trigger: { type: 'webhook', secret: SECRET },
      entry: 'done',
      limits: { max_steps: 5 },
      nodes: [{ id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } }],
    }),
  });
  expect(created.statusCode, created.body).toBe(201);
  const id = z.object({ id: z.string() }).parse(JSON.parse(created.body)).id;
  const published = await h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/publish`,
    headers,
  });
  expect(published.statusCode, published.body).toBe(200);
  return id;
}

/** A workspace's own hook_workflow setting, through the settings API as that workspace. */
async function setHookLimit(workspaceId: string, value: number): Promise<void> {
  const admin = await key(workspaceId, ['settings:manage']);
  const put = await h.app.inject({
    method: 'PUT',
    url: '/settings/runtime/hook_workflow',
    headers: { ...admin, 'content-type': 'application/json' },
    payload: JSON.stringify({ version: 0, value }),
  });
  expect(put.statusCode, put.body).toBe(200);
}

const fire = (id: string, ip: string, secret = SECRET) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    remoteAddress: ip,
    headers: { 'content-type': 'application/json', 'x-relay-secret': secret },
    payload: '{}',
  });

describe('webhooks in multi mode (REQ-766)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_TENANCY: 'multi',
        RELAY_DEMO_TOKEN: '',
        RELAY_DEMO_TOKEN_DISABLED: 'true',
        RELAY_RATE_LIMITS: 'true',
        RELAY_RATE_WINDOW_SECONDS: '60',
        RELAY_RATE_HOOK_IP: '3',
      },
    });
    await h.db.insertInto('organizations').values({ id: 'org_hook_b', name: 'B' }).execute();
    await h.db
      .insertInto('workspaces')
      .values({ id: B, org_id: 'org_hook_b', name: 'B' })
      .execute();
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it("REQ-766: the path is /hooks/{id} with the server's wf_<ulid> id, whatever slug the client chose", async () => {
    const id = await hooked(B, 'orders');
    expect(id).toMatch(/^wf_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect((await fire(id, nextIp())).statusCode).toBe(202);
    // The slug names nothing on the webhook path.
    expect((await fire('orders', nextIp())).statusCode).toBe(404);
  });

  it('REQ-766: probing unknown ids counts against the per-address limit, before any lookup', async () => {
    const ip = nextIp();
    const codes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      codes.push((await fire(`wf_01JZZZZZZZZZZZZZZZZZZZZZ${String(i)}A`, ip)).statusCode);
    }
    expect(codes).toEqual([404, 404, 404, 429, 429]);
  });

  it("REQ-766: one tenant's flood of its own workflow leaves another tenant's workflow alone", async () => {
    await setHookLimit(DEFAULT_WORKSPACE_ID, 4);
    const a = await hooked(DEFAULT_WORKSPACE_ID, 'a-flooded');
    const b = await hooked(B, 'b-quiet');
    // Fresh addresses each time, so only A's per-workflow limit (4) is in play; B keeps the default.
    const flood: number[] = [];
    for (let i = 0; i < 6; i += 1) flood.push((await fire(a, nextIp())).statusCode);
    expect(flood).toEqual([202, 202, 202, 202, 429, 429]);
    expect((await fire(b, nextIp())).statusCode).toBe(202);
  });

  it("REQ-766: each tenant's own hook_workflow setting applies to its workflows only", async () => {
    await setHookLimit(B, 1);
    const b = await hooked(B, 'b-tight');
    const a = await hooked(DEFAULT_WORKSPACE_ID, 'a-default');
    const bCodes = [(await fire(b, nextIp())).statusCode, (await fire(b, nextIp())).statusCode];
    expect(bCodes).toEqual([202, 429]);
    const aCodes = [(await fire(a, nextIp())).statusCode, (await fire(a, nextIp())).statusCode];
    // A's own limit (4) was set before this test and has room for both.
    expect(aCodes).toEqual([202, 202]);
  });
});
