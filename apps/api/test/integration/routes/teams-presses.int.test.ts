import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ApprovalPolicyList, TriggerResponse, type WorkspaceRole } from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { BOT_FRAMEWORK_METADATA_URL } from '../../../src/lib/bot-framework-token.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-462 part three, D-1358: Approve and Reject on the Teams card arrive as Adaptive Card
// actions, decide as the linked person through the same service as the console, and are
// answered with the card to show in place of the pressed one.
const APP = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const TENANT = '11111111-2222-3333-4444-555555555555';
const SERVICE = 'https://smba.trafficmanager.net/emea/';
const KEYS_URL = 'https://login.botframework.com/v1/.well-known/keys';
const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const GATE = 'finance_gate';

let h: ApiHarness;
let signing: CryptoKey;
let published: JWK & { endorsements: string[] };
let seq = 0;

const Answer = z.strictObject({
  statusCode: z.literal(200),
  type: z.literal('application/vnd.microsoft.card.adaptive'),
  value: z.looseObject({
    body: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
    actions: z
      .array(
        z.looseObject({
          type: z.string(),
          verb: z.string().optional(),
          url: z.string().optional(),
        }),
      )
      .optional(),
  }),
});
type Card = z.infer<typeof Answer>['value'];
const texts = (c: Card) => c.body.flatMap((b) => (b.text === undefined ? [] : [b.text]));
const verbs = (c: Card) => (c.actions ?? []).flatMap((a) => (a.verb === undefined ? [] : [a.verb]));

/** A fresh Entra object id per call, so tests don't share accounts. */
const aad = (): string => {
  seq += 1;
  return `0000000b-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
};

function token(): Promise<string> {
  return new SignJWT({ serviceUrl: SERVICE })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://api.botframework.com')
    .setAudience(APP)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1_000) + 3_600)
    .sign(signing);
}

interface Press {
  readonly who: string;
  readonly verb: 'relay.approve' | 'relay.reject' | 'relay.refresh' | 'someone.else';
  readonly runId: string;
  readonly reason?: string;
  readonly text?: string;
}

async function press(p: Press, over: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/integrations/teams/messages',
    headers: { ...JSON_TYPE, authorization: `Bearer ${await token()}` },
    payload: JSON.stringify({
      type: 'invoke',
      name: 'adaptiveCard/action',
      id: `act-${String((seq += 1))}`,
      channelId: 'msteams',
      serviceUrl: SERVICE,
      from: { id: `29:${p.who}`, name: 'Ana‮Lima', aadObjectId: p.who },
      recipient: { id: `28:${APP}`, name: 'Relay' },
      conversation: {
        id: '19:general@thread.tacv2',
        conversationType: 'channel',
        tenantId: TENANT,
      },
      channelData: { tenant: { id: TENANT } },
      value: {
        action: {
          type: 'Action.Execute',
          verb: p.verb,
          data: {
            r: p.runId,
            n: GATE,
            t: p.text ?? 'Run is waiting for approval.',
            ...(p.reason === undefined ? {} : { reason: p.reason }),
          },
        },
        trigger: p.verb === 'relay.refresh' ? 'automatic' : 'manual',
      },
      ...over,
    }),
  });
  return res;
}

async function card(p: Press): Promise<Card> {
  const res = await press(p);
  expect(res.statusCode, res.body).toBe(200);
  return Answer.parse(JSON.parse(res.body)).value;
}

async function member(
  role: WorkspaceRole,
): Promise<{ id: string; headers: Record<string, string> }> {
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
    email: `teams-press${String(seq)}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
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

/** An expense run parked at its finance gate. */
async function pending(): Promise<{ runId: string; approvalId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_teams_press_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { runId: run_id, approvalId };
}

/** Links a Teams user to a member through the real flow: an unlinked press, then the console. */
async function linked(role: WorkspaceRole, who: string) {
  const m = await member(role);
  const { runId } = await pending();
  const offered = await card({ who, verb: 'relay.approve', runId });
  const url = offered.actions?.find((a) => a.type === 'Action.OpenUrl')?.url ?? '';
  const code = /#\/link\/teams\/([A-Za-z0-9_-]{43})$/.exec(url)?.[1];
  if (code === undefined) throw new Error(`no link in ${JSON.stringify(offered)}`);
  const res = await h.app.inject({
    method: 'POST',
    url: '/teams/links',
    headers: { ...m.headers, ...JSON_TYPE },
    payload: JSON.stringify({ code, tenant_id: TENANT, aad_object_id: who }),
  });
  expect(res.statusCode, res.body).toBe(201);
  return m;
}

const approval = (id: string) =>
  h.db
    .selectFrom('approvals')
    .select(['status', 'decided_via', 'decided_by_user_id', 'decided_role', 'comment'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

async function requireApprovals(
  required: number,
  formSchema: Record<string, unknown> | null = null,
): Promise<void> {
  const listed = await h.app.inject({
    method: 'GET',
    url: `/workflows/${EXPENSE}/approval-policies`,
    headers: AUTH,
  });
  const version =
    ApprovalPolicyList.parse(JSON.parse(listed.body)).policies.find((p) => p.node_id === GATE)
      ?.version ?? 0;
  const res = await h.app.inject({
    method: 'PUT',
    url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({
      version,
      required_approvals: required,
      approver_user_ids: [],
      form_schema: formSchema,
      expires_after_seconds: null,
    }),
  });
  expect(res.statusCode, res.body).toBe(200);
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signing = pair.privateKey;
  published = { ...(await exportJWK(pair.publicKey)), kid: 'k1', endorsements: ['msteams'] };
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_TEAMS_APPROVALS: 'true',
      RELAY_TEAMS_APP_ID: APP,
      RELAY_TEAMS_APP_PASSWORD: 'teams-app-client-secret-for-tests',
      RELAY_TEAMS_TENANT_ID: TENANT,
      RELAY_PUBLIC_URL: 'https://relay.example.com/',
      RELAY_APPROVAL_POLICIES: 'true',
    },
    teamsFetchJson: (url) => {
      if (url === BOT_FRAMEWORK_METADATA_URL) return Promise.resolve({ jwks_uri: KEYS_URL });
      if (url === KEYS_URL) return Promise.resolve({ keys: [published] });
      return Promise.reject(new Error(`unexpected ${url}`));
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

describe('Teams card presses (production, RELAY_TEAMS_APPROVALS on)', () => {
  it('REQ-462: an unlinked Teams user gets the card back with a link that names their account, and nothing is decided', async () => {
    const who = aad();
    const { runId, approvalId } = await pending();
    const c = await card({ who, verb: 'relay.approve', runId });
    expect(texts(c)[0]).toBe('Run is waiting for approval.');
    expect(texts(c)[1]).toMatch(/^Link your Teams account to Relay/);
    expect(verbs(c)).toEqual(['relay.approve', 'relay.reject']);
    const url = c.actions?.find((a) => a.type === 'Action.OpenUrl')?.url ?? '';
    expect(url).toMatch(
      /^https:\/\/relay\.example\.com\/console\/#\/link\/teams\/[A-Za-z0-9_-]{43}$/,
    );
    const code = url.split('/').at(-1) ?? '';
    const m = await member('viewer');
    const preview = await h.app.inject({
      method: 'POST',
      url: '/teams/links/preview',
      headers: { ...m.headers, ...JSON_TYPE },
      payload: JSON.stringify({ code }),
    });
    expect(JSON.parse(preview.body)).toMatchObject({
      tenant_id: TENANT,
      aad_object_id: who,
      user_name: 'Ana Lima',
    });
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-462: a linked approver approves from Teams as themselves, and gets the final card; the audit row carries the request id', async () => {
    const who = aad();
    const m = await linked('approver', who);
    const { runId, approvalId } = await pending();
    const res = await press({ who, verb: 'relay.approve', runId });
    expect(res.statusCode, res.body).toBe(200);
    const c = Answer.parse(JSON.parse(res.body)).value;
    expect(verbs(c)).toEqual([]);
    expect(texts(c)[1]).toBe(
      `Approved by Ana Lima for run ${runId} of workflow ${EXPENSE} at step ${GATE}.`,
    );
    expect(await approval(approvalId)).toMatchObject({
      status: 'approved',
      decided_via: 'teams',
      decided_by_user_id: m.id,
      decided_role: 'approver',
    });
    const read = await h.app.inject({
      method: 'GET',
      url: `/approvals/${approvalId}`,
      headers: AUTH,
    });
    expect(JSON.parse(read.body)).toMatchObject({ decided_via: 'teams', decided_by_user_id: m.id });
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_id', 'summary', 'request_id'])
      .where('target_id', '=', approvalId)
      .execute();
    expect(audit.map((a) => a.actor_id)).toEqual([m.id]);
    expect(audit[0]?.summary).toMatchObject({ decided_via: 'teams' });
    expect(audit[0]?.request_id).toBe(res.headers['x-request-id']);
    expect(audit[0]?.request_id).toEqual(expect.any(String));
  });

  it('REQ-462: Reject needs a reason from the box, which becomes the decision comment', async () => {
    const who = aad();
    await linked('approver', who);
    const { runId, approvalId } = await pending();
    const bare = await card({ who, verb: 'relay.reject', runId, reason: '   ' });
    expect(texts(bare)[1]).toBe('Type a reason in the box, then press Reject.');
    expect((await approval(approvalId)).status).toBe('pending');
    const c = await card({ who, verb: 'relay.reject', runId, reason: ' over budget ' });
    expect(texts(c)[1]).toMatch(/^Rejected by Ana Lima .* Reason: over budget$/);
    expect(await approval(approvalId)).toMatchObject({
      status: 'rejected',
      decided_via: 'teams',
      comment: 'over budget',
    });
  });

  it('REQ-462: a linked viewer, or a person who left the workspace, is refused on the card and nothing is decided', async () => {
    const viewer = aad();
    await linked('viewer', viewer);
    const gone = aad();
    const left = await linked('approver', gone);
    await h.db.deleteFrom('workspace_memberships').where('user_id', '=', left.id).execute();
    const { runId, approvalId } = await pending();
    const v = await card({ who: viewer, verb: 'relay.approve', runId });
    expect(texts(v)[1]).toBe(
      'Your Relay role does not allow deciding approvals for this workflow.',
    );
    expect(verbs(v)).toEqual(['relay.approve', 'relay.reject']);
    const g = await card({ who: gone, verb: 'relay.approve', runId });
    expect(texts(g)[1]).toBe('Your linked Relay account is not a member of this workspace.');
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-462: on a 2-of-N gate a vote keeps the buttons, a repeat vote is refused, and the last vote decides', async () => {
    const one = aad();
    const two = aad();
    await linked('approver', one);
    const second = await linked('approver', two);
    await requireApprovals(2);
    const { runId, approvalId } = await pending();
    await requireApprovals(1);
    const first = await card({ who: one, verb: 'relay.approve', runId });
    expect(texts(first)[1]).toBe('Your vote is recorded; the approval needs more votes.');
    expect(verbs(first)).toEqual(['relay.approve', 'relay.reject']);
    const again = await card({ who: one, verb: 'relay.approve', runId });
    expect(texts(again)[1]).toBe(
      'You have already voted on this approval; it still needs more votes.',
    );
    expect((await approval(approvalId)).status).toBe('pending');
    const last = await card({ who: two, verb: 'relay.approve', runId });
    expect(verbs(last)).toEqual([]);
    expect(await approval(approvalId)).toMatchObject({
      status: 'approved',
      decided_via: 'teams',
      decided_by_user_id: second.id,
    });
  });

  it('REQ-462: a gate with a form sends the approver to the console, and nothing is decided', async () => {
    const who = aad();
    await linked('approver', who);
    await requireApprovals(1, {
      type: 'object',
      properties: { cost_center: { type: 'string' } },
      required: ['cost_center'],
    });
    const { runId, approvalId } = await pending();
    await requireApprovals(1);
    const c = await card({ who, verb: 'relay.approve', runId });
    expect(texts(c)[1]).toBe(
      'This approval needs more than a button; decide it in Relay at https://relay.example.com/console/#/approvals.',
    );
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-462: a refresh shows the live state to anyone in the tenant: buttons while pending, where it ended after', async () => {
    const { runId, approvalId } = await pending();
    const stranger = aad();
    const live = await card({
      who: stranger,
      verb: 'relay.refresh',
      runId,
      text: 'Pay run waiting.',
    });
    expect(texts(live)).toEqual(['Pay run waiting.']);
    expect(verbs(live)).toEqual(['relay.approve', 'relay.reject']);
    const res = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/reject`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ comment: 'not this month' }),
    });
    expect(res.statusCode, res.body).toBe(200);
    const after = await card({
      who: stranger,
      verb: 'relay.refresh',
      runId,
      text: 'Pay run waiting.',
    });
    expect(verbs(after)).toEqual([]);
    expect(texts(after)[1]).toBe(
      `Approval for run ${runId} of workflow ${EXPENSE} at step ${GATE}: rejected in Relay.`,
    );
    // A refresh never offers a link or spends anything.
    expect(
      await h.db
        .selectFrom('teams_link_codes')
        .select('aad_object_id')
        .where('aad_object_id', '=', stranger)
        .execute(),
    ).toEqual([]);
  });

  it('REQ-462: a press on an approval decided in the console shows where it ended', async () => {
    const who = aad();
    await linked('approver', who);
    const { runId, approvalId } = await pending();
    await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({}),
    });
    const c = await card({ who, verb: 'relay.reject', runId, reason: 'late' });
    expect(verbs(c)).toEqual([]);
    expect(texts(c)[1]).toBe(
      `Approval for run ${runId} of workflow ${EXPENSE} at step ${GATE}: approved in Relay.`,
    );
  });

  it("REQ-462: a press without an Entra object id, or with data that is not the card's, is a 400; another verb is ignored", async () => {
    const { runId, approvalId } = await pending();
    const noId = await press(
      { who: aad(), verb: 'relay.approve', runId },
      { from: { id: '29:x', name: 'X' } },
    );
    expect(noId.statusCode).toBe(400);
    const badRun = await press({ who: aad(), verb: 'relay.approve', runId: 'not-a-run' });
    expect(badRun.statusCode).toBe(400);
    const other = await press({ who: aad(), verb: 'someone.else', runId });
    expect(other.statusCode).toBe(200);
    expect(other.body).not.toContain('statusCode');
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-462: a press from another tenant is refused before anything is read', async () => {
    const { runId, approvalId } = await pending();
    const res = await press(
      { who: aad(), verb: 'relay.approve', runId },
      { channelData: { tenant: { id: '99999999-2222-3333-4444-555555555555' } } },
    );
    expect(res.statusCode).toBe(403);
    expect((await approval(approvalId)).status).toBe('pending');
  });
});
