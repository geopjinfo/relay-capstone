import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signApprovalLink, type ApprovalLinkClaims } from '@relay/clients';
import {
  EmailApprovalLinkPreview,
  ErrorBody,
  TriggerResponse,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-464, D-1496: an emailed link names one gate step, one decision and one address. Opening it
// decides nothing; the addressee confirms it signed in, through the console's own decision path.
const SECRET = 'approval-link-secret-for-tests-0123456789';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
let seq = 0;

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_EMAIL_APPROVALS: 'true',
      RELAY_APPROVAL_LINK_SECRET: SECRET,
    },
  });
  await h.seed();
});
afterAll(async () => h.close());

async function member(role: WorkspaceRole) {
  seq += 1;
  const email = `Mail${String(seq)}@Example.com`;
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
    email,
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
    email,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

/** An expense run parked at its finance gate, with the gate's node and step. */
async function pending() {
  const res = await h.app.inject({
    method: 'POST',
    url: '/hooks/wf_expense_approval',
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_mail_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  const row = await h.db
    .selectFrom('approvals')
    .select(['node_id', 'step_seq'])
    .where('id', '=', approvalId)
    .executeTakeFirstOrThrow();
  return { runId: run_id, approvalId, nodeId: row.node_id, stepSeq: row.step_seq };
}

const link = (
  gate: { runId: string; nodeId: string; stepSeq: number },
  email: string,
  over: Partial<ApprovalLinkClaims> = {},
) =>
  signApprovalLink(SECRET, {
    runId: gate.runId,
    nodeId: gate.nodeId,
    stepSeq: gate.stepSeq,
    decision: 'approve',
    email,
    expiresAt: Math.floor(Date.now() / 1_000) + 3_600,
    ...over,
  });

const post = (path: 'preview' | 'confirm', headers: Record<string, string>, payload: object) =>
  h.app.inject({ method: 'POST', url: `/approvals/email-links/${path}`, headers, payload });

const statusOf = async (id: string) =>
  await h.db
    .selectFrom('approvals')
    .select(['status', 'decided_via', 'decided_by_user_id', 'comment'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

describe('approval email links', () => {
  it('REQ-464: preview names the gate and decision and decides nothing', async () => {
    const approver = await member('approver');
    const gate = await pending();
    const res = await post('preview', approver.headers, { token: link(gate, approver.email) });
    expect(res.statusCode, res.body).toBe(200);
    expect(EmailApprovalLinkPreview.parse(res.json())).toMatchObject({
      decision: 'approve',
      run_id: gate.runId,
      node_id: gate.nodeId,
      step_seq: gate.stepSeq,
      workflow_id: 'wf_expense_approval',
      approval_id: gate.approvalId,
      approval_status: 'pending',
    });
    expect((await statusOf(gate.approvalId)).status).toBe('pending');
  });

  it('REQ-464: the addressee confirms it as their session, audited as from the email link, and it works once', async () => {
    const approver = await member('approver');
    const gate = await pending();
    const token = link(gate, approver.email, { decision: 'reject' });
    const res = await post('confirm', approver.headers, { token, comment: 'Over budget' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ status: 'rejected', run_status: 'cancelled' });
    expect(await statusOf(gate.approvalId)).toEqual({
      status: 'rejected',
      decided_via: 'session',
      decided_by_user_id: approver.id,
      comment: 'Over budget',
    });
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('target_id', '=', gate.approvalId)
      .where('action', '=', 'rejected')
      .executeTakeFirstOrThrow();
    expect(audit.summary).toMatchObject({ link: 'email', comment: 'Over budget' });

    const again = await post('confirm', approver.headers, { token });
    expect(again.statusCode).toBe(409);
    expect(errorOf(again.body).code).toBe('approval_already_decided');
  });

  it('REQ-464: a forwarded link is refused for anyone but the address it was sent to', async () => {
    const [to, other] = [await member('approver'), await member('admin')];
    const gate = await pending();
    const token = link(gate, to.email);
    for (const path of ['preview', 'confirm'] as const) {
      const res = await post(path, other.headers, { token });
      expect(res.statusCode).toBe(403);
    }
    expect((await statusOf(gate.approvalId)).status).toBe('pending');
  });

  it('REQ-464: a tampered, foreign or expired link is a 422 and decides nothing', async () => {
    const approver = await member('approver');
    const gate = await pending();
    const now = Math.floor(Date.now() / 1_000);
    const tokens = [
      `${link(gate, approver.email)}x`,
      signApprovalLink('some-other-deployment-secret-0123456789', {
        ...gate,
        decision: 'approve',
        email: approver.email,
        expiresAt: now + 60,
      }),
      link(gate, approver.email, { expiresAt: now - 1 }),
    ];
    for (const token of tokens) {
      const res = await post('confirm', approver.headers, { token });
      expect(res.statusCode).toBe(422);
      expect(errorOf(res.body).code).toBe('approval_link_invalid');
    }
    expect((await statusOf(gate.approvalId)).status).toBe('pending');
  });

  it('REQ-464: the link binds its step, and the person still needs approvals:decide', async () => {
    const viewer = await member('viewer');
    const gate = await pending();
    const refused = await post('confirm', viewer.headers, { token: link(gate, viewer.email) });
    expect(refused.statusCode).toBe(403);
    const approver = await member('approver');
    const elsewhere = await post('confirm', approver.headers, {
      token: link({ ...gate, stepSeq: gate.stepSeq + 5 }, approver.email),
    });
    expect(elsewhere.statusCode).toBe(404);
    const otherNode = await post('confirm', approver.headers, {
      token: link({ ...gate, nodeId: 'not_the_gate' }, approver.email),
    });
    expect(otherNode.statusCode).toBe(404);
    expect((await statusOf(gate.approvalId)).status).toBe('pending');
  });

  it('REQ-464: a workflow grant counts as it does in the console, so a viewer granted approver may confirm', async () => {
    const viewer = await member('viewer');
    await h.db
      .insertInto('workflow_grants')
      .values({
        workspace_id: DEFAULT_WORKSPACE_ID,
        workflow_id: 'wf_expense_approval',
        user_id: viewer.id,
        role: 'approver',
      })
      .execute();
    const gate = await pending();
    const res = await post('confirm', viewer.headers, { token: link(gate, viewer.email) });
    expect(res.statusCode, res.body).toBe(200);
    expect((await statusOf(gate.approvalId)).status).toBe('approved');
  });

  it('REQ-464: an API key or the demo token cannot preview or confirm a link', async () => {
    const approver = await member('approver');
    const gate = await pending();
    const k = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_email_links',
      name: 'email links',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: ['approvals:read', 'approvals:decide'],
      createdByUserId: null,
      expiresAt: null,
    });
    const token = link(gate, approver.email);
    for (const headers of [AUTH, { authorization: `Bearer ${k.key}` }]) {
      for (const path of ['preview', 'confirm'] as const) {
        const res = await post(path, headers, { token });
        expect(res.statusCode, `${path} ${res.body}`).toBe(403);
      }
    }
    expect((await statusOf(gate.approvalId)).status).toBe('pending');
  });
});
