import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CreatedApiKey,
  DecisionResponse,
  ErrorBody,
  TriggerResponse,
  type WorkspaceRole,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createMembersRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createAccessAdminService } from '../../../src/services/access-admin-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const SLOW = 'wf_slow_fulfillment';
const EXPENSE = 'wf_expense_approval';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

interface Member {
  readonly id: string;
  readonly email: string;
  readonly headers: Record<string, string>;
}

let seq = 0;

/** A signed-in user with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Member> {
  seq += 1;
  const email = `decider${String(seq)}@example.com`;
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

/** An expense run paused at its gate, with a pending approval. */
async function pendingApproval(h: ApiHarness): Promise<{ approvalId: string; runId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_id_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { approvalId, runId: run_id };
}

const row = (h: ApiHarness, id: string) =>
  h.db
    .selectFrom('approvals')
    .select(['decided_by', 'decided_via', 'decided_by_user_id', 'decided_role', 'comment'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

describe('approver identity (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_NO_SELF_APPROVAL: 'true',
      },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const decide = (who: Record<string, string>, id: string, verb: string, body?: unknown) =>
    h.app.inject({
      method: 'POST',
      url: `/approvals/${id}/${verb}`,
      headers: { ...who, ...JSON_TYPE },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  it('REQ-214: a person’s decision records their user, the session and the role they held there', async () => {
    const m = await member(h, 'viewer');
    // Raised to approver on this workflow only; the record says approver, not viewer.
    expect(
      (
        await createAccessAdminService({
          uow: createUnitOfWork(h.db, (ex) => ({
            users: createUserRepository(ex),
            access: createAccessRepository(ex, DEFAULT_SCOPE),
            members: createMembersRepository(ex, DEFAULT_SCOPE),
            audit: createAuditRepository(ex),
          })),
        }).grant(m.email, EXPENSE, 'approver')
      ).ok,
    ).toBe(true);
    const { approvalId } = await pendingApproval(h);
    const res = await decide(m.headers, approvalId, 'approve', { comment: '  within budget  ' });
    expect(res.statusCode).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(res.body))).toMatchObject({
      status: 'approved',
      decided_by: m.id,
      decided_via: 'session',
      decided_by_user_id: m.id,
      decided_role: 'approver',
      comment: 'within budget',
    });
    expect(await row(h, approvalId)).toEqual({
      decided_by: m.id,
      decided_via: 'session',
      decided_by_user_id: m.id,
      decided_role: 'approver',
      comment: 'within budget',
    });
    const listed = await h.app.inject({ method: 'GET', url: '/approvals', headers: AUTH });
    expect(JSON.parse(listed.body)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: approvalId,
          decided_via: 'session',
          comment: 'within budget',
        }),
      ]),
    );
  });

  it('REQ-214: a reject names its decider in the run error, and the demo token stays v1', async () => {
    const m = await member(h, 'approver');
    const { approvalId, runId } = await pendingApproval(h);
    expect((await decide(m.headers, approvalId, 'reject')).statusCode).toBe(200);
    const run = await h.db
      .selectFrom('runs')
      .select('error')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(run.error).toMatchObject({ message: `Rejected at finance_gate by ${m.id}` });

    const demo = await pendingApproval(h);
    const res = await decide(AUTH, demo.approvalId, 'approve');
    const body: unknown = JSON.parse(res.body);
    expect(body).toMatchObject({ decided_by: 'demo-approver' });
    expect(Object.keys(z.record(z.string(), z.unknown()).parse(body)).sort()).toEqual(
      [
        'created_at',
        'decided_at',
        'decided_by',
        'id',
        'message',
        'node_id',
        'run_id',
        'run_status',
        'status',
        'step_seq',
        'workflow_id',
      ].sort(),
    );
    expect((await row(h, demo.approvalId)).decided_via).toBe('demo_token');
  });

  it('REQ-214: a comment is trimmed, bounded to 1000 characters, and never blank', async () => {
    const { approvalId } = await pendingApproval(h);
    const long = await decide(AUTH, approvalId, 'approve', { comment: 'x'.repeat(1001) });
    expect(long.statusCode).toBe(400);
    const blank = await decide(AUTH, approvalId, 'approve', { comment: '   ' });
    expect(blank.statusCode).toBe(400);
    const extra = await decide(AUTH, approvalId, 'approve', { reason: 'x' });
    expect(extra.statusCode).toBe(400);
    expect((await decide(AUTH, approvalId, 'approve', {})).statusCode).toBe(200);
  });

  it('REQ-214: with no-self-approval on, the person who started a run cannot decide it', async () => {
    const starter = await member(h, 'editor');
    const other = await member(h, 'approver');
    const started = await h.app.inject({
      method: 'POST',
      url: `/workflows/${SLOW}/trigger`,
      headers: { ...starter.headers, ...JSON_TYPE },
      payload: JSON.stringify({ input: {} }),
    });
    const { run_id } = TriggerResponse.parse(JSON.parse(started.body));
    const recorded = await h.db
      .selectFrom('runs')
      .select('triggered_by_user_id')
      .where('id', '=', run_id)
      .executeTakeFirstOrThrow();
    expect(recorded.triggered_by_user_id).toBe(starter.id);
    const approvalId = `apr_self_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run_id, { approvalId });
    const self = await decide(starter.headers, approvalId, 'approve');
    expect(self.statusCode).toBe(403);
    expect(errorOf(self.body).message).toBe(
      'You started this run, so someone else must decide its approval',
    );
    // A reject is refused the same way.
    expect((await decide(starter.headers, approvalId, 'reject')).statusCode).toBe(403);
    // Refused whole: the approval is still pending, so someone else can decide it.
    expect((await row(h, approvalId)).decided_via).toBeNull();
    expect((await decide(other.headers, approvalId, 'approve')).statusCode).toBe(200);
    // Once decided, the starter gets the 409 anyone would, not the 403.
    const late = await decide(starter.headers, approvalId, 'reject');
    expect(late.statusCode).toBe(409);
    expect(errorOf(late.body).code).toBe('approval_already_decided');
  });

  it('REQ-214: an API key decides as itself, and a run it starts records no starter', async () => {
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        name: 'decider',
        scopes: ['runs:write', 'approvals:decide'],
      }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const bearer = { authorization: `Bearer ${key.key}` };
    const started = await h.app.inject({
      method: 'POST',
      url: `/workflows/${SLOW}/trigger`,
      headers: { ...bearer, ...JSON_TYPE },
      payload: JSON.stringify({ input: {} }),
    });
    const { run_id } = TriggerResponse.parse(JSON.parse(started.body));
    const recorded = await h.db
      .selectFrom('runs')
      .select('triggered_by_user_id')
      .where('id', '=', run_id)
      .executeTakeFirstOrThrow();
    expect(recorded.triggered_by_user_id).toBeNull();
    const approvalId = `apr_key_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run_id, { approvalId });
    const res = await decide(bearer, approvalId, 'approve');
    expect(res.statusCode).toBe(200);
    const body = z.record(z.string(), z.unknown()).parse(JSON.parse(res.body));
    expect(body).toMatchObject({ decided_by: key.id, decided_via: 'api_key' });
    expect(Object.keys(body)).not.toContain('decided_by_user_id');
    expect(Object.keys(body)).not.toContain('decided_role');
    expect(await row(h, approvalId)).toEqual({
      decided_by: key.id,
      decided_via: 'api_key',
      decided_by_user_id: null,
      decided_role: null,
      comment: null,
    });
  });
});

describe('approver identity under graded', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi();
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-214: graded refuses a comment body as v1 did and answers the v1 object', async () => {
    const { approvalId } = await pendingApproval(h);
    const withComment = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ comment: 'hi' }),
    });
    expect(withComment.statusCode).toBe(400);
    const res = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...AUTH, ...JSON_TYPE },
    });
    expect(res.statusCode).toBe(200);
    expect(
      Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(res.body))),
    ).not.toContain('decided_via');
  });
});
