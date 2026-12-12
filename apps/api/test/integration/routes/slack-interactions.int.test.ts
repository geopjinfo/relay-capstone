import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ApprovalPolicyList,
  ErrorBody,
  SlackLinkPreview,
  TriggerResponse,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { signSlackRequest } from '../../../src/lib/slack-signature.js';
import type { SlackReply } from '../../../src/services/slack-interaction-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-461 part two, D-1332: Slack's Approve and Reject presses, signed by Slack, decide as the
// linked person through the same service as the console, and answer through response_url.
const SECRET = 'slack-signing-secret-for-tests';
const JSON_TYPE = { 'content-type': 'application/json' };
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const EXPENSE = 'wf_expense_approval';
const GATE = 'finance_gate';
const RESPONSE_URL = 'https://hooks.slack.com/actions/T0TEAM/1/abc';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
let seq = 0;
const replies: { url: string; reply: SlackReply }[] = [];
let slackDown = false;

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
    email: `press${String(seq)}@example.com`,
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
  const approvalId = `apr_press_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { runId: run_id, approvalId };
}

interface Press {
  readonly slackUser: string;
  readonly action: 'relay_approve' | 'relay_reject' | 'something_else';
  readonly runId: string;
  readonly nodeId?: string;
  readonly reason?: string;
  readonly responseUrl?: string;
}

function body(p: Press): string {
  const payload = {
    type: 'block_actions',
    team: { id: 'T0TEAM', domain: 'acme' },
    user: { id: p.slackUser, username: 'ana.lima', team_id: 'T0TEAM' },
    response_url: p.responseUrl ?? RESPONSE_URL,
    actions: [
      {
        action_id: p.action,
        block_id: 'relay_decide',
        value: JSON.stringify({ r: p.runId, n: p.nodeId ?? GATE }),
      },
    ],
    state: {
      values: {
        relay_reason_block: { relay_reason: { type: 'plain_text_input', value: p.reason ?? null } },
      },
    },
  };
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

function press(p: Press, opts: { at?: number; signature?: string | null } = {}) {
  const raw = body(p);
  const at = opts.at ?? Math.floor(Date.now() / 1_000);
  const signature =
    opts.signature === undefined ? signSlackRequest(SECRET, at, raw) : opts.signature;
  return h.app.inject({
    method: 'POST',
    url: '/integrations/slack/interactions',
    headers: {
      ...FORM,
      'x-slack-request-timestamp': String(at),
      ...(signature === null ? {} : { 'x-slack-signature': signature }),
    },
    payload: raw,
  });
}

/** The reply Slack got for the last press; replies are sent after the 200, so wait for it. */
async function lastReply(): Promise<{ url: string; reply: SlackReply }> {
  for (let i = 0; i < 50 && replies.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const last = replies.at(-1);
  if (last === undefined) throw new Error('no Slack reply was sent');
  return last;
}

/** Links a Slack user to a member through the real flow: an unlinked press, then the console. */
async function linked(role: WorkspaceRole, slackUser: string) {
  const m = await member(role);
  const { runId } = await pending();
  replies.length = 0;
  await press({ slackUser, action: 'relay_approve', runId });
  const { reply } = await lastReply();
  const code = /#\/link\/slack\/([A-Za-z0-9_-]{43})\|/.exec(reply.text)?.[1];
  if (code === undefined) throw new Error(`no link in ${reply.text}`);
  const res = await h.app.inject({
    method: 'POST',
    url: '/slack/links',
    headers: { ...m.headers, ...JSON_TYPE },
    payload: JSON.stringify({ code }),
  });
  expect(res.statusCode).toBe(201);
  replies.length = 0;
  return m;
}

const approval = (id: string) =>
  h.db
    .selectFrom('approvals')
    .select(['status', 'decided_via', 'decided_by_user_id', 'decided_role', 'comment'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_SLACK_APPROVALS: 'true',
      RELAY_SLACK_SIGNING_SECRET: SECRET,
      RELAY_PUBLIC_URL: 'https://relay.example.com',
      RELAY_APPROVAL_POLICIES: 'true',
    },
    slackRespond: (url, reply) => {
      replies.push({ url, reply });
      return slackDown ? Promise.reject(new Error('slack is down')) : Promise.resolve();
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  replies.length = 0;
  slackDown = false;
});

/** Sets how many approvals the finance gate needs; a run keeps the policy it started under. */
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

describe('/integrations/slack/interactions (production, RELAY_SLACK_APPROVALS on)', () => {
  it('REQ-461: an unsigned, wrongly signed or stale request is refused and decides nothing', async () => {
    const { runId, approvalId } = await pending();
    const p: Press = { slackUser: 'U0NOSIG', action: 'relay_approve', runId };
    const missing = await press(p, { signature: null });
    expect(missing.statusCode).toBe(401);
    expect(errorOf(missing.body).code).toBe('webhook_signature_missing');
    const wrong = await press(p, { signature: `v0=${'0'.repeat(64)}` });
    expect(wrong.statusCode).toBe(403);
    expect(errorOf(wrong.body).code).toBe('webhook_signature_invalid');
    const stale = await press(p, { at: Math.floor(Date.now() / 1_000) - 301 });
    expect(stale.statusCode).toBe(403);
    expect((await approval(approvalId)).status).toBe('pending');
    expect(replies).toEqual([]);
  });

  it('REQ-461: an unlinked Slack user is offered a private link that names their account', async () => {
    const { runId, approvalId } = await pending();
    const res = await press({ slackUser: 'U0NEW', action: 'relay_approve', runId });
    expect(res.statusCode).toBe(200);
    const { url, reply } = await lastReply();
    expect(url).toBe(RESPONSE_URL);
    expect(reply.kind).toBe('private');
    expect(reply.text).toContain('https://relay.example.com/console/#/link/slack/');
    const code = /#\/link\/slack\/([A-Za-z0-9_-]{43})\|/.exec(reply.text)?.[1] ?? '';
    const m = await member('viewer');
    const preview = await h.app.inject({
      method: 'POST',
      url: '/slack/links/preview',
      headers: { ...m.headers, ...JSON_TYPE },
      payload: JSON.stringify({ code }),
    });
    expect(SlackLinkPreview.parse(JSON.parse(preview.body))).toMatchObject({
      slack_team_id: 'T0TEAM',
      slack_user_id: 'U0NEW',
      slack_user_name: 'ana.lima',
      slack_team_domain: 'acme',
    });
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-461: a linked approver approves from Slack as themselves, and the message shows it; the audit row carries the request id', async () => {
    const m = await linked('approver', 'U0ANA');
    const { runId, approvalId } = await pending();
    const res = await press({ slackUser: 'U0ANA', action: 'relay_approve', runId });
    expect(res.statusCode).toBe(200);
    expect(await approval(approvalId)).toEqual({
      status: 'approved',
      decided_via: 'slack',
      decided_by_user_id: m.id,
      decided_role: 'approver',
      comment: null,
    });
    const job = await h.db
      .selectFrom('jobs')
      .select('state')
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(job.state).toBe('ready');
    const { reply } = await lastReply();
    expect(reply).toEqual({
      kind: 'final',
      text: `Approved by <@U0ANA> for run ${runId} of workflow ${EXPENSE} at step ${GATE}.`,
    });
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_type', 'actor_id', 'channel', 'summary', 'request_id'])
      .where('area', '=', 'approvals')
      .where('target_id', '=', approvalId)
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({ actor_type: 'user', actor_id: m.id, channel: 'api' });
    expect(audit.summary).toMatchObject({ decided_via: 'slack' });
    expect(audit.request_id).toEqual(expect.any(String));
    expect(audit.request_id).toBe(res.headers['x-request-id']);
    // A second press finds nothing pending and replaces the message with where it ended.
    replies.length = 0;
    await press({ slackUser: 'U0ANA', action: 'relay_reject', runId, reason: 'late' });
    expect((await lastReply()).reply).toEqual({
      kind: 'final',
      text: `Approval for run ${runId} of workflow ${EXPENSE} at step ${GATE}: approved in Relay.`,
    });
  });

  it('REQ-461: Reject needs a reason from the box, which becomes the decision comment', async () => {
    const m = await linked('approver', 'U0BEN');
    const { runId, approvalId } = await pending();
    await press({ slackUser: 'U0BEN', action: 'relay_reject', runId, reason: '   ' });
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'Type a reason in the box, then press Reject.',
    });
    expect((await approval(approvalId)).status).toBe('pending');
    replies.length = 0;
    await press({
      slackUser: 'U0BEN',
      action: 'relay_reject',
      runId,
      reason: 'Wrong <amount> & date',
    });
    expect(await approval(approvalId)).toEqual({
      status: 'rejected',
      decided_via: 'slack',
      decided_by_user_id: m.id,
      decided_role: 'approver',
      comment: 'Wrong <amount> & date',
    });
    const run = await h.db
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(run.status).toBe('cancelled');
    // Slack's markup characters are escaped, so the reason can't mention or link anyone.
    expect((await lastReply()).reply.text).toContain('Reason: Wrong &lt;amount&gt; &amp; date');
  });

  it('REQ-461: a linked viewer is refused privately and the approval stays pending', async () => {
    await linked('viewer', 'U0VIEW');
    const { runId, approvalId } = await pending();
    await press({ slackUser: 'U0VIEW', action: 'relay_approve', runId });
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'Your Relay role does not allow deciding approvals for this workflow.',
    });
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-461: a linked person who left the workspace is refused', async () => {
    const m = await linked('approver', 'U0GONE');
    await h.db.deleteFrom('workspace_memberships').where('user_id', '=', m.id).execute();
    const { runId, approvalId } = await pending();
    await press({ slackUser: 'U0GONE', action: 'relay_approve', runId });
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'Your linked Relay account is not a member of this workspace.',
    });
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-461: a reply address off hooks.slack.com, or another action, decides nothing and gets no reply', async () => {
    await linked('approver', 'U0EVE');
    const { runId, approvalId } = await pending();
    const off = await press({
      slackUser: 'U0EVE',
      action: 'relay_approve',
      runId,
      responseUrl: 'https://evil.example.com/hook',
    });
    expect(off.statusCode).toBe(200);
    const other = await press({ slackUser: 'U0EVE', action: 'something_else', runId });
    expect(other.statusCode).toBe(200);
    const wrongNode = await press({
      slackUser: 'U0EVE',
      action: 'relay_approve',
      runId,
      nodeId: 'not_a_gate',
    });
    expect(wrongNode.statusCode).toBe(200);
    expect((await approval(approvalId)).status).toBe('pending');
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'Nothing is waiting for approval here.',
    });
    expect(replies).toHaveLength(1);
  });

  it('REQ-461: a request without Slack headers is a 401 before its body is read', async () => {
    const plainText = await h.app.inject({
      method: 'POST',
      url: '/integrations/slack/interactions',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello',
    });
    expect(plainText.statusCode).toBe(401);
    expect(errorOf(plainText.body).code).toBe('webhook_signature_missing');
    const huge = await h.app.inject({
      method: 'POST',
      url: '/integrations/slack/interactions',
      headers: FORM,
      payload: `payload=${'x'.repeat(300 * 1024)}`,
    });
    expect(huge.statusCode).toBe(401);
  });

  it('REQ-461: the form parser stays on the Slack route, so a form post to a hook is still a 415', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: `/hooks/${EXPENSE}`,
      headers: { ...FORM, 'x-relay-secret': 'whsec_expense_774' },
      payload: 'employee_email=dev1%40example.com',
    });
    expect(res.statusCode).toBe(415);
  });

  it('REQ-461: on a 2-of-N gate a vote is private, a repeat vote keeps the buttons, and the last vote decides', async () => {
    await linked('approver', 'U0VOTE1');
    const second = await linked('approver', 'U0VOTE2');
    await requireApprovals(2);
    const { runId, approvalId } = await pending();
    await requireApprovals(1);
    await press({ slackUser: 'U0VOTE1', action: 'relay_approve', runId });
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'Your vote is recorded; the approval needs more votes.',
    });
    replies.length = 0;
    await press({ slackUser: 'U0VOTE1', action: 'relay_approve', runId });
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'You have already voted on this approval; it still needs more votes.',
    });
    expect((await approval(approvalId)).status).toBe('pending');
    replies.length = 0;
    await press({ slackUser: 'U0VOTE2', action: 'relay_approve', runId });
    expect((await lastReply()).reply.kind).toBe('final');
    expect(await approval(approvalId)).toMatchObject({
      status: 'approved',
      decided_via: 'slack',
      decided_by_user_id: second.id,
    });
  });

  it('REQ-461: a gate with a form sends the approver to the console, and nothing is decided', async () => {
    await linked('approver', 'U0FORM');
    await requireApprovals(1, {
      type: 'object',
      properties: { cost_center: { type: 'string' } },
      required: ['cost_center'],
    });
    const { runId, approvalId } = await pending();
    await requireApprovals(1);
    await press({ slackUser: 'U0FORM', action: 'relay_approve', runId });
    expect((await lastReply()).reply).toEqual({
      kind: 'private',
      text: 'This approval needs more than a button; decide it in Relay: <https://relay.example.com/console/#/approvals|open approvals>.',
    });
    expect((await approval(approvalId)).status).toBe('pending');
  });

  it('REQ-461: a press on an approval decided in the console replaces the message with where it ended', async () => {
    await linked('approver', 'U0LATE');
    const { runId, approvalId } = await pending();
    const res = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/reject`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ comment: 'not this month' }),
    });
    expect(res.statusCode, res.body).toBe(200);
    await press({ slackUser: 'U0LATE', action: 'relay_approve', runId });
    expect((await lastReply()).reply).toEqual({
      kind: 'final',
      text: `Approval for run ${runId} of workflow ${EXPENSE} at step ${GATE}: rejected in Relay.`,
    });
    expect((await approval(approvalId)).status).toBe('rejected');
  });

  it('REQ-461: a reply Slack fails to take leaves the 200 and the decision in place', async () => {
    await linked('approver', 'U0DOWN');
    const { runId, approvalId } = await pending();
    slackDown = true;
    const res = await press({ slackUser: 'U0DOWN', action: 'relay_approve', runId });
    expect(res.statusCode).toBe(200);
    await lastReply();
    expect((await approval(approvalId)).status).toBe('approved');
  });

  it('REQ-461: a body that is not a Slack payload is a 400 once signed', async () => {
    const raw = 'payload=not-json';
    const at = Math.floor(Date.now() / 1_000);
    const res = await h.app.inject({
      method: 'POST',
      url: '/integrations/slack/interactions',
      headers: {
        ...FORM,
        'x-slack-request-timestamp': String(at),
        'x-slack-signature': signSlackRequest(SECRET, at, raw),
      },
      payload: raw,
    });
    expect(res.statusCode).toBe(400);
  });

  it("REQ-477: a block_actions payload from Slack's own Bolt tests, its extra fields left in, links and decides", async () => {
    // Slack's payload with only the button ours, so fields our own tests never send pass through.
    const recorded = z
      .object({ payload: z.record(z.string(), z.unknown()) })
      .parse(
        JSON.parse(
          readFileSync(
            new URL('../../fixtures/vendors/slack-block-actions.json', import.meta.url),
            'utf8',
          ),
        ),
      ).payload;
    const signedPress = (runId: string) => {
      const actions = z.array(z.record(z.string(), z.unknown())).parse(recorded['actions']);
      const raw = new URLSearchParams({
        payload: JSON.stringify({
          ...recorded,
          actions: actions.map((a) => ({
            ...a,
            action_id: 'relay_approve',
            value: JSON.stringify({ r: runId, n: GATE }),
          })),
        }),
      }).toString();
      const at = Math.floor(Date.now() / 1_000);
      return h.app.inject({
        method: 'POST',
        url: '/integrations/slack/interactions',
        headers: {
          ...FORM,
          'x-slack-request-timestamp': String(at),
          'x-slack-signature': signSlackRequest(SECRET, at, raw),
        },
        payload: raw,
      });
    };
    const m = await member('approver');
    const first = await pending();
    expect((await signedPress(first.runId)).statusCode).toBe(200);
    const offered = await lastReply();
    expect(offered.url).toBe('https://hooks.slack.com/actions/T111/111/random-value');
    expect(offered.reply.kind).toBe('private');
    expect((await approval(first.approvalId)).status).toBe('pending');
    const code = /#\/link\/slack\/([A-Za-z0-9_-]{43})\|/.exec(offered.reply.text)?.[1] ?? '';
    const linkedRes = await h.app.inject({
      method: 'POST',
      url: '/slack/links',
      headers: { ...m.headers, ...JSON_TYPE },
      payload: JSON.stringify({ code }),
    });
    expect(linkedRes.statusCode).toBe(201);
    replies.length = 0;
    const { runId, approvalId } = await pending();
    expect((await signedPress(runId)).statusCode).toBe(200);
    expect(await approval(approvalId)).toMatchObject({
      status: 'approved',
      decided_via: 'slack',
      decided_by_user_id: m.id,
    });
  });
});
