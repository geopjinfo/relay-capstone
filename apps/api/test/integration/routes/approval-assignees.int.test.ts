import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  ApprovalPolicy,
  ApprovalPolicyList,
  ApprovalVotes,
  CreatedApiKey,
  DecisionResponse,
  ErrorBody,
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
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-488 part three, D-1573: a gate's approver chosen from run data. The policy names a path
// into the run's input; the workspace member with that email decides with the named approvers.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const GATE = 'finance_gate';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

interface Member {
  readonly id: string;
  readonly email: string;
  readonly headers: Record<string, string>;
}

let h: ApiHarness;
let seq = 0;

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_APPROVAL_POLICIES: 'true',
      RELAY_NO_SELF_APPROVAL: 'true',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

/** A signed-in approver, given a session row directly (login is REQ-211's test). */
async function member(
  role: WorkspaceRole = 'approver',
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): Promise<Member> {
  seq += 1;
  const email = `assignee${String(seq)}@example.com`;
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
    workspaceId,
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

async function putPolicy(body: Record<string, unknown>) {
  const list = await h.app.inject({
    method: 'GET',
    url: `/workflows/${EXPENSE}/approval-policies`,
    headers: AUTH,
  });
  const version =
    ApprovalPolicyList.parse(JSON.parse(list.body)).policies.find((p) => p.node_id === GATE)
      ?.version ?? 0;
  return h.app.inject({
    method: 'PUT',
    url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
    headers: JSON_AUTH,
    payload: JSON.stringify({ version, required_approvals: 1, ...body }),
  });
}

async function policy(body: Record<string, unknown>) {
  const res = await putPolicy(body);
  expect(res.statusCode, res.body).toBe(200);
  return ApprovalPolicy.parse(JSON.parse(res.body));
}

/** An expense run with `extra` in its input, paused at its gate. */
async function pendingGate(extra: Record<string, unknown>) {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250, ...extra }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_asg_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { approvalId, runId: run_id };
}

const decide = (who: Record<string, string>, id: string, verb = 'approve') =>
  h.app.inject({
    method: 'POST',
    url: `/approvals/${id}/${verb}`,
    headers: { ...who, 'content-type': 'application/json' },
    payload: JSON.stringify(verb === 'reject' ? { reason: 'no' } : {}),
  });

const votesOf = async (id: string) =>
  ApprovalVotes.parse(
    JSON.parse(
      (await h.app.inject({ method: 'GET', url: `/approvals/${id}/votes`, headers: AUTH })).body,
    ),
  );

const lastAudit = (approvalId: string) =>
  h.db
    .selectFrom('audit_events')
    .select(['action', 'summary'])
    .where('target_id', '=', approvalId)
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow();

const openedAgo = (approvalId: string, seconds: number) =>
  sql`UPDATE approvals SET created_at = now() - make_interval(secs => ${seconds})
      WHERE id = ${approvalId}`.execute(h.db);

describe('approval assignees from run data (production, RELAY_APPROVAL_POLICIES)', () => {
  it('REQ-488: the member the input names decides with the named approvers, and the audit says so', async () => {
    const [named, manager, other] = [await member(), await member(), await member()];
    const saved = await policy({
      approver_user_ids: [named.id],
      assignee_input_path: 'manager.email',
    });
    expect(saved.assignee_input_path).toBe('manager.email');
    // Case differs from the stored email: the match ignores it.
    const { approvalId, runId } = await pendingGate({
      manager: { email: manager.email.toUpperCase() },
    });
    expect((await votesOf(approvalId)).assignee_user_id).toBe(manager.id);

    const refused = await decide(other.headers, approvalId);
    expect(refused.statusCode).toBe(403);
    expect(errorOf(refused.body).message).toBe("Only this gate's named approvers can decide it");
    const ok = await decide(manager.headers, approvalId);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(ok.body)).status).toBe('approved');
    expect(await lastAudit(approvalId)).toMatchObject({
      action: 'approved',
      summary: { run_id: runId, assigned: true },
    });

    // A named approver needs no assignee and isn't marked as one.
    const second = await pendingGate({ manager: { email: manager.email } });
    expect((await decide(named.headers, second.approvalId)).statusCode).toBe(200);
    expect((await lastAudit(second.approvalId)).summary).not.toHaveProperty('assigned');
  });

  it('REQ-488: the assignee counts toward N-of-M as one more approver', async () => {
    const [named, manager] = [await member(), await member()];
    await policy({
      required_approvals: 2,
      approver_user_ids: [named.id],
      assignee_input_path: 'approver',
      expires_after_seconds: 3_600,
    });
    const { approvalId } = await pendingGate({ approver: manager.email });
    expect((await decide(manager.headers, approvalId)).statusCode).toBe(200);
    expect((await votesOf(approvalId)).votes.map((v) => v.user_id)).toEqual([manager.id]);
    expect(await lastAudit(approvalId)).toMatchObject({
      action: 'vote_recorded',
      summary: { assigned: true, votes: 1, required: 2 },
    });
    expect((await decide(named.headers, approvalId)).statusCode).toBe(200);
    expect((await lastAudit(approvalId)).action).toBe('approved');
  });

  it('REQ-488: an input naming nobody here, a non-text value, or a disabled member opens the gate to no one extra', async () => {
    const [manager, gone, backup] = [await member(), await member(), await member()];
    await sql`UPDATE users SET disabled_at = now() WHERE id = ${gone.id}`.execute(h.db);
    await policy({
      assignee_input_path: 'manager',
      escalate_after_seconds: 600,
      escalation_user_ids: [backup.id],
    });
    for (const value of ['stranger@example.com', { email: manager.email }, 42, gone.email]) {
      const { approvalId } = await pendingGate({ manager: value });
      expect((await votesOf(approvalId)).assignee_user_id).toBeNull();
      expect((await decide(manager.headers, approvalId)).statusCode).toBe(403);
      // Not even the demo token: with an assignee path the gate is never open to anyone.
      expect((await decide(AUTH, approvalId)).statusCode).toBe(403);
    }
    // The backup approvers are the fallback once the gate escalates.
    const { approvalId } = await pendingGate({ manager: 'stranger@example.com' });
    expect((await decide(backup.headers, approvalId)).statusCode).toBe(403);
    await openedAgo(approvalId, 700);
    const late = await decide(backup.headers, approvalId);
    expect(late.statusCode, late.body).toBe(200);
    expect((await lastAudit(approvalId)).summary).toMatchObject({ escalated: true });
  });

  it('REQ-488: only a member of this workspace, found through a string at the path, is the assignee', async () => {
    await sql`INSERT INTO workspaces (id, org_id, name) VALUES ('ws_asg_other', ${DEFAULT_ORG_ID}, 'Other')
              ON CONFLICT DO NOTHING`.execute(h.db);
    const [named, owner, outsider] = [
      await member(),
      await member(),
      await member('approver', 'ws_asg_other'),
    ];
    await policy({ approver_user_ids: [named.id], assignee_input_path: 'items.1.owner_email' });
    // An array index resolves at decision time.
    const indexed = await pendingGate({
      items: [{ owner_email: 'nobody@example.com' }, { owner_email: owner.email }],
    });
    expect((await votesOf(indexed.approvalId)).assignee_user_id).toBe(owner.id);
    expect((await decide(owner.headers, indexed.approvalId)).statusCode).toBe(200);

    for (const items of [
      [{}, { owner_email: outsider.email }],
      [{}, { owner_email: null }],
      [{}, {}],
      [],
    ]) {
      const { approvalId } = await pendingGate({ items });
      expect((await votesOf(approvalId)).assignee_user_id, JSON.stringify(items)).toBeNull();
    }
    const omitted = await pendingGate({});
    expect((await votesOf(omitted.approvalId)).assignee_user_id).toBeNull();

    // An API key has no person to match, so a gate with a path refuses it.
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: JSON_AUTH,
      payload: JSON.stringify({ name: 'assignee-decider', scopes: ['approvals:decide'] }),
    });
    expect(made.statusCode, made.body).toBe(201);
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    expect(
      (await decide({ authorization: `Bearer ${key.key}` }, omitted.approvalId)).statusCode,
    ).toBe(403);

    // An assignee who is already named decides as named, not as assigned.
    const both = await pendingGate({ items: [{}, { owner_email: named.email }] });
    expect((await votesOf(both.approvalId)).assignee_user_id).toBe(named.id);
    expect((await decide(named.headers, both.approvalId)).statusCode).toBe(200);
    expect((await lastAudit(both.approvalId)).summary).not.toHaveProperty('assigned');
  });

  it('REQ-488: the assignee is refused when they started the run, under no-self-approval', async () => {
    const [self, named] = [await member('editor'), await member()];
    await policy({ approver_user_ids: [named.id], assignee_input_path: 'boss' });
    const started = await h.app.inject({
      method: 'POST',
      url: `/workflows/${EXPENSE}/trigger`,
      headers: { ...self.headers, 'content-type': 'application/json' },
      payload: JSON.stringify({
        input: { employee_email: 'dev1@example.com', amount_usd: 500, boss: self.email },
      }),
    });
    expect(started.statusCode, started.body).toBe(202);
    const { run_id } = TriggerResponse.parse(JSON.parse(started.body));
    const approvalId = `apr_asg_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run_id, { approvalId });
    expect((await votesOf(approvalId)).assignee_user_id).toBe(self.id);
    const own = await decide(self.headers, approvalId);
    expect(own.statusCode).toBe(403);
    expect(errorOf(own.body).message).toBe(
      'You started this run, so someone else must decide its approval',
    );
  });

  it('REQ-488: an assignee path is refused unless it is a plain path with a fallback that can reach the count', async () => {
    const named = await member();
    for (const body of [
      { approver_user_ids: [named.id], assignee_input_path: 'manager[0]' },
      { approver_user_ids: [named.id], assignee_input_path: '{{input.manager}}' },
      { approver_user_ids: [named.id], assignee_input_path: 'a.b.c.d.e.f.g.h.i' },
      { approver_user_ids: [named.id], assignee_input_path: '' },
      { assignee_input_path: 'manager' },
      { required_approvals: 3, approver_user_ids: [named.id], assignee_input_path: 'manager' },
      // Needs the assignee's vote with no backup or expiry: an input naming nobody would stall it.
      { required_approvals: 2, approver_user_ids: [named.id], assignee_input_path: 'manager' },
    ]) {
      const res = await putPolicy(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(
      (
        await policy({
          required_approvals: 2,
          approver_user_ids: [named.id],
          assignee_input_path: 'items.0.owner_email',
          expires_after_seconds: 3_600,
        })
      ).assignee_input_path,
    ).toBe('items.0.owner_email');
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('action', '=', 'policy_changed')
      .where('target_id', '=', EXPENSE)
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(audit.summary).toMatchObject({ assignee_input_path: 'items.0.owner_email' });
    expect((await policy({})).assignee_input_path).toBeNull();
  });
});

describe('approval assignees under graded', () => {
  it('REQ-488: under graded the policy and votes routes, and with them assignees, do not exist', async () => {
    const g = await startApi({ env: { RELAY_PROFILE: 'graded' } });
    try {
      await g.seed();
      const put = await g.app.inject({
        method: 'PUT',
        url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
        headers: JSON_AUTH,
        payload: JSON.stringify({ version: 0, required_approvals: 1, assignee_input_path: 'm' }),
      });
      expect(put.statusCode).toBe(404);
      const votes = await g.app.inject({
        method: 'GET',
        url: '/approvals/apr_any/votes',
        headers: AUTH,
      });
      expect(votes.statusCode).toBe(404);
    } finally {
      await g.close();
    }
  });
});
