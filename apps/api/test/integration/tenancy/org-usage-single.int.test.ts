import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrgUsage, USAGE_METRICS, usageLevel } from '@relay/contract';
import { createSessionRepository, DEFAULT_ORG_ID, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-755 in single mode: the one org's usage, on the unlimited plan, whatever its plan row says.
let h: ApiHarness;

async function signedIn(role: 'owner' | 'member'): Promise<Record<string, string>> {
  const id = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id, email: `${role}-${id}@example.com` })
    .execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: id, org_id: DEFAULT_ORG_ID, role })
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
  return { cookie: sessionCookie(minted.token, 60).split(';')[0] ?? '', 'x-relay-csrf': '1' };
}

beforeAll(async () => {
  h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
});
afterAll(async () => {
  await h.close();
});

describe('org usage in single mode (REQ-755)', () => {
  it('REQ-755: a graded api has no usage route', async () => {
    const graded = await startApi({ database: h.tdb, purgeLogin: false });
    try {
      const res = await graded.app.inject({ url: '/orgs/default/usage' });
      expect(res.statusCode, res.body).toBe(404);
    } finally {
      await graded.close();
    }
  });

  it('REQ-755: the default org reads the unlimited plan with no limits, every line ok', async () => {
    // A limit stored on the one org's plan isn't held in single mode, so it isn't shown either.
    await h.db
      .updateTable('org_plans')
      .set({ limits: JSON.stringify({ runs_per_month: 0 }) })
      .where('org_id', '=', DEFAULT_ORG_ID)
      .execute();
    const res = await h.app.inject({
      url: '/orgs/default/usage',
      headers: await signedIn('owner'),
    });
    expect(res.statusCode, res.body).toBe(200);
    const u = OrgUsage.parse(JSON.parse(res.body));
    expect(u.plan).toBe('unlimited');
    expect(u.lines.map((l) => l.metric)).toEqual([...USAGE_METRICS]);
    expect(u.lines.every((l) => l.limit === null)).toBe(true);
    expect(u.lines.every((l) => usageLevel(l.used, l.limit) === 'ok')).toBe(true);
    expect(u.lines.find((l) => l.metric === 'workspaces')?.used).toBe(1);
  });

  it('REQ-755: a plain member of the default org is refused', async () => {
    const res = await h.app.inject({
      url: '/orgs/default/usage',
      headers: await signedIn('member'),
    });
    expect(res.statusCode).toBe(403);
  });
});
