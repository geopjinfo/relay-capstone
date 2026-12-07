import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreatedApiKey,
  ErrorBody,
  ProductionApproval,
  SlackLinkPreview,
  SlackLink,
  SlackLinkList,
  TriggerResponse,
} from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createSlackLinkRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createSlackLinkService } from '../../../src/services/slack-link-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-461 part one, D-1330: a Slack account is linked to the signed-in person who spends the
// one-time code Slack offered, and an approval decided from Slack reads back as such.
const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest();

let h: ApiHarness;
let seq = 0;

async function member(): Promise<{ id: string; headers: Record<string, string> }> {
  seq += 1;
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `slack${String(seq)}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'viewer',
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return {
    id: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

/** What the interaction endpoint does for an unlinked click: a code for that Slack account. */
async function offer(teamId: string, userId: string): Promise<string> {
  const service = createSlackLinkService({
    uow: createUnitOfWork(h.db, (ex) => ({
      slackLinks: createSlackLinkRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex, DEFAULT_SCOPE),
    })),
  });
  const res = await service.offer({
    teamId,
    userId,
    userName: 'ana.lima<b>',
    teamDomain: 'Acme Corp',
  });
  if (!res.ok) throw new Error(res.error.message);
  return res.value.code;
}

const link = (
  headers: Record<string, string>,
  code: string,
  shown: { slack_team_id?: string; slack_user_id?: string } = {},
) =>
  h.app.inject({
    method: 'POST',
    url: '/slack/links',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ code, ...shown }),
  });

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_SLACK_APPROVALS: 'true',
      RELAY_SLACK_SIGNING_SECRET: 'slack-signing-secret-for-tests',
      RELAY_PUBLIC_URL: 'https://relay.example.com/',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

describe('/slack/links (production, RELAY_SLACK_APPROVALS on)', () => {
  it('REQ-461: a signed-in person spends a code once, links that Slack account, and it is audited', async () => {
    const m = await member();
    const code = await offer('T0TEAM', 'U0ALICE');
    const res = await link(m.headers, code);
    expect(res.statusCode).toBe(201);
    expect(SlackLink.parse(JSON.parse(res.body))).toMatchObject({
      slack_team_id: 'T0TEAM',
      slack_user_id: 'U0ALICE',
    });
    const listed = await h.app.inject({ method: 'GET', url: '/slack/links', headers: m.headers });
    expect(SlackLinkList.parse(JSON.parse(listed.body)).links).toEqual([
      expect.objectContaining({ slack_team_id: 'T0TEAM', slack_user_id: 'U0ALICE' }),
    ]);
    const again = await link((await member()).headers, code);
    expect(again.statusCode).toBe(422);
    expect(errorOf(again.body).code).toBe('slack_link_invalid');
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_id', 'action', 'target_id', 'summary'])
      .where('area', '=', 'auth')
      .where('action', '=', 'slack_linked')
      .where('actor_id', '=', m.id)
      .execute();
    expect(audit).toEqual([
      {
        actor_id: m.id,
        action: 'slack_linked',
        target_id: m.id,
        summary: { slack_team_id: 'T0TEAM', slack_user_id: 'U0ALICE' },
      },
    ]);
  });

  it('REQ-461: a preview shows whose Slack account a code is for, without using it', async () => {
    const m = await member();
    const code = await offer('T0TEAM', 'U0PREVIEW');
    const preview = (who: Record<string, string>) =>
      h.app.inject({
        method: 'POST',
        url: '/slack/links/preview',
        headers: { ...who, ...JSON_TYPE },
        payload: JSON.stringify({ code }),
      });
    const res = await preview(m.headers);
    expect(res.statusCode).toBe(200);
    const body = SlackLinkPreview.parse(JSON.parse(res.body));
    // Names come back as plain text, whatever Slack sent.
    expect(body).toMatchObject({
      slack_team_id: 'T0TEAM',
      slack_user_id: 'U0PREVIEW',
      slack_user_name: 'ana.lima_b_',
      slack_team_domain: 'acme-corp',
    });
    const left = Date.parse(body.expires_at) - Date.now();
    expect(left).toBeGreaterThan(9 * 60_000);
    expect(left).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    expect((await preview(AUTH)).statusCode).toBe(403);
    // Still unspent.
    expect((await link(m.headers, code)).statusCode).toBe(201);
    expect((await preview(m.headers)).statusCode).toBe(422);
  });

  it('REQ-461: a link names the account the preview showed; another account is refused and the code stays unspent', async () => {
    const m = await member();
    const code = await offer('T0TEAM', 'U0SHOWN');
    for (const shown of [
      { slack_team_id: 'T0TEAM', slack_user_id: 'U0OTHER' },
      { slack_team_id: 'T0ELSE', slack_user_id: 'U0SHOWN' },
    ]) {
      const res = await link(m.headers, code, shown);
      expect(res.statusCode).toBe(422);
      expect(errorOf(res.body).code).toBe('slack_link_invalid');
      expect(errorOf(res.body).message).toContain('another Slack account');
    }
    // One without the other is malformed.
    expect((await link(m.headers, code, { slack_user_id: 'U0SHOWN' })).statusCode).toBe(400);
    expect((await link(m.headers, code, { slack_team_id: 'T0TEAM' })).statusCode).toBe(400);
    const ok = await link(m.headers, code, { slack_team_id: 'T0TEAM', slack_user_id: 'U0SHOWN' });
    expect(ok.statusCode).toBe(201);
    // A spent code is refused the same way with or without the account.
    const spent = await link(m.headers, code, {
      slack_team_id: 'T0TEAM',
      slack_user_id: 'U0SHOWN',
    });
    expect(spent.statusCode).toBe(422);
    expect(errorOf(spent.body).message).not.toContain('another Slack account');
  });

  it('REQ-461: an expired code is a 422 over the API too', async () => {
    const code = await offer('T0TEAM', 'U0LATE');
    await h.db
      .updateTable('slack_link_codes')
      .set({
        created_at: new Date(Date.now() - 20 * 60_000),
        expires_at: new Date(Date.now() - 1_000),
      })
      .where('code_hash', '=', sha(code))
      .execute();
    const res = await link((await member()).headers, code);
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body).code).toBe('slack_link_invalid');
  });

  it('REQ-461: an API key can not call the link routes, whatever its scopes', async () => {
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        name: 'slack-probe',
        scopes: ['workflows:read', 'runs:read', 'runs:write', 'approvals:read', 'approvals:decide'],
      }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const bearer = { authorization: `Bearer ${key.key}` };
    const code = await offer('T0TEAM', 'U0KEY');
    expect((await link(bearer, code)).statusCode).toBe(403);
    expect(
      (await h.app.inject({ method: 'GET', url: '/slack/links', headers: bearer })).statusCode,
    ).toBe(403);
  });

  it('REQ-461: moving a link to someone else records that the first person lost it', async () => {
    const first = await member();
    const second = await member();
    await link(first.headers, await offer('T0TEAM', 'U0MOVE'));
    expect((await link(second.headers, await offer('T0TEAM', 'U0MOVE'))).statusCode).toBe(201);
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['action', 'target_id', 'summary'])
      .where('action', '=', 'slack_unlinked')
      .where('target_id', '=', first.id)
      .execute();
    expect(rows).toEqual([
      {
        action: 'slack_unlinked',
        target_id: first.id,
        summary: { slack_team_id: 'T0TEAM', slack_user_id: 'U0MOVE', moved_to: second.id },
      },
    ]);
  });

  it('REQ-461: removing a membership leaves the link in place', async () => {
    const m = await member();
    await link(m.headers, await offer('T0TEAM', 'U0LEFT'));
    await h.db.deleteFrom('workspace_memberships').where('user_id', '=', m.id).execute();
    const kept = await h.db
      .selectFrom('slack_user_links')
      .select('user_id')
      .where('slack_user_id', '=', 'U0LEFT')
      .execute();
    expect(kept).toEqual([{ user_id: m.id }]);
  });

  it('REQ-461: only a person links: the demo token is refused, and a key can not call the route', async () => {
    const code = await offer('T0TEAM', 'U0TOKEN');
    const res = await link(AUTH, code);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res.body).message).toMatch(/signed-in session/);
    // The code is still unspent, so the person can use it.
    expect((await link((await member()).headers, code)).statusCode).toBe(201);
  });

  it('REQ-461: a malformed code is a 400 and an unknown one a 422', async () => {
    const m = await member();
    expect((await link(m.headers, 'short')).statusCode).toBe(400);
    const unknown = await link(m.headers, 'A'.repeat(43));
    expect(unknown.statusCode).toBe(422);
    expect(errorOf(unknown.body).code).toBe('slack_link_invalid');
  });

  it('REQ-461: a person removes their own link, and only their own', async () => {
    const m = await member();
    const other = await member();
    await link(m.headers, await offer('T0TEAM', 'U0BOB'));
    const del = (who: Record<string, string>) =>
      h.app.inject({ method: 'DELETE', url: '/slack/links/T0TEAM/U0BOB', headers: who });
    expect((await del(other.headers)).statusCode).toBe(404);
    expect((await del(m.headers)).statusCode).toBe(204);
    expect((await del(m.headers)).statusCode).toBe(404);
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_id', 'target_id', 'summary'])
      .where('action', '=', 'slack_unlinked')
      .where('actor_id', '=', m.id)
      .execute();
    expect(audit).toEqual([
      {
        actor_id: m.id,
        target_id: m.id,
        summary: { slack_team_id: 'T0TEAM', slack_user_id: 'U0BOB' },
      },
    ]);
    const listed = await h.app.inject({ method: 'GET', url: '/slack/links', headers: m.headers });
    expect(SlackLinkList.parse(JSON.parse(listed.body)).links).toEqual([]);
  });

  it('REQ-461: an approval decided from Slack reads back with decided_via slack', async () => {
    const m = await member();
    const trigger = await h.app.inject({
      method: 'POST',
      url: `/hooks/${EXPENSE}`,
      headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
      payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
    });
    const { run_id } = TriggerResponse.parse(JSON.parse(trigger.body));
    const approvalId = `apr_slack_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run_id, { approvalId });
    // The decision service records a Slack click like this; the endpoint arrives in part two.
    await h.db
      .updateTable('approvals')
      .set({
        status: 'approved',
        decided_by: m.id,
        decided_at: new Date(),
        decided_via: 'slack',
        decided_by_user_id: m.id,
        decided_role: 'approver',
      })
      .where('id', '=', approvalId)
      .execute();
    const res = await h.app.inject({
      method: 'GET',
      url: `/approvals/${approvalId}`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect(ProductionApproval.parse(JSON.parse(res.body))).toMatchObject({
      decided_via: 'slack',
      decided_by_user_id: m.id,
      decided_role: 'approver',
    });
  });
});
