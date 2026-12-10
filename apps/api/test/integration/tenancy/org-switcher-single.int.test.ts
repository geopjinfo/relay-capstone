import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MyOrgs } from '@relay/contract';
import { createSessionRepository, DEFAULT_ORG_ID, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-731 in single mode: the routes answer, with the one org, and nobody may make another.
let h: ApiHarness;
let headers: Record<string, string>;

beforeAll(async () => {
  h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
  const id = `usr_${randomUUID()}`;
  await h.db.insertInto('users').values({ id, email: 'solo@example.com' }).execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: id, org_id: DEFAULT_ORG_ID, role: 'owner' })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: id, role: 'owner' })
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
  headers = { cookie: sessionCookie(minted.token, 60).split(';')[0] ?? '', 'x-relay-csrf': '1' };
});
afterAll(async () => {
  await h.close();
});

describe('org switcher routes in single mode (REQ-731)', () => {
  it('REQ-731: a single install lists its one org and workspace and offers no new org', async () => {
    const res = await h.app.inject({ url: '/me/orgs', headers });
    expect(res.statusCode, res.body).toBe(200);
    const body = MyOrgs.parse(JSON.parse(res.body));
    expect(body.can_create_org).toBe(false);
    expect(body.orgs.map((o) => [o.slug, o.role, o.workspaces.map((w) => w.slug)])).toEqual([
      ['default', 'owner', ['default']],
    ]);
  });

  it('REQ-730: a single install refuses a new org', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/orgs',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'Second', slug: 'second' }),
    });
    expect(res.statusCode).toBe(403);
  });
});
