import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WORKSPACE_HEADER } from '@relay/contract';
import { createApiKeyRepository, createSessionRepository } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-730 part 3b: an archived workspace takes no new work from sessions, keys or webhooks, and
// a restore brings all of it back (D-2143).
const WS = 'ws_arch';
const SECRET = 'arch-hook-secret-0123456789';
let h: ApiHarness;

async function apiKey(): Promise<Record<string, string>> {
  const minted = mintApiKey('test');
  await createApiKeyRepository(h.db, { workspaceId: WS }).create({
    id: 'key_arch00001',
    name: 'archived',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['workflows:read', 'workflows:write'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

async function session(): Promise<Record<string, string>> {
  const id = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id, email: `${id}@example.com` })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: WS, user_id: id, role: 'admin' })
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
  const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
  return { cookie, 'x-relay-csrf': '1', [WORKSPACE_HEADER]: WS };
}

const archive = (archived: boolean) =>
  h.db
    .updateTable('workspaces')
    .set({ archived_at: archived ? new Date() : null })
    .where('id', '=', WS)
    .execute();

const hook = (id: string) =>
  h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': SECRET },
    payload: '{}',
  });

beforeAll(async () => {
  setTenancyMode('multi');
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_DEMO_TOKEN: '',
      RELAY_DEMO_TOKEN_DISABLED: 'true',
      RELAY_LOCAL_LOGIN: 'true',
    },
  });
  await h.db.insertInto('organizations').values({ id: 'org_arch', name: 'Arch' }).execute();
  await h.db
    .insertInto('workspaces')
    .values([
      { id: WS, org_id: 'org_arch', name: 'Archived' },
      { id: 'ws_arch_keep', org_id: 'org_arch', name: 'Kept' },
    ])
    .execute();
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
});

describe('archived workspaces (REQ-730)', () => {
  it('REQ-730: an archived workspace refuses sessions, API keys and webhooks until it is restored', async () => {
    const key = await apiKey();
    const signedIn = await session();
    const made = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...key, 'content-type': 'application/json' },
      payload: JSON.stringify({
        id: 'arch-hook',
        name: 'Arch hook',
        trigger: { type: 'webhook', secret: SECRET },
        entry: 'done',
        limits: { max_steps: 5 },
        nodes: [
          { id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } },
        ],
      }),
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = z.object({ id: z.string() }).parse(JSON.parse(made.body)).id;
    const published = await h.app.inject({
      method: 'POST',
      url: `/workflows/${id}/publish`,
      headers: key,
    });
    expect(published.statusCode, published.body).toBe(200);
    expect((await hook(id)).statusCode).toBe(202);

    await archive(true);
    expect((await h.app.inject({ url: '/workflows', headers: key })).statusCode).toBe(401);
    expect((await h.app.inject({ url: '/workflows', headers: signedIn })).statusCode).toBe(404);
    expect((await hook(id)).statusCode).toBe(404);
    const runs = await h.db.selectFrom('runs').select('id').where('workflow_id', '=', id).execute();
    expect(runs).toHaveLength(1);

    await archive(false);
    expect((await h.app.inject({ url: '/workflows', headers: key })).statusCode).toBe(200);
    expect((await h.app.inject({ url: '/workflows', headers: signedIn })).statusCode).toBe(200);
    expect((await hook(id)).statusCode).toBe(202);
  });
});
