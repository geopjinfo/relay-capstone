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

const JSON_TYPE = { 'content-type': 'application/json' };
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
  const email = `policy${String(seq)}@example.com`;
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
  const approvalId = `apr_pol_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { approvalId, runId: run_id };
}

const GATE = 'finance_gate';

describe('approval policies (production, RELAY_APPROVAL_POLICIES)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_API_KEYS: 'true',
        RELAY_APPROVAL_POLICIES: 'true',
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
  const current = async (): Promise<number> => {
    const res = await h.app.inject({
      method: 'GET',
      url: `/workflows/${EXPENSE}/approval-policies`,
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(200);
    return (
      ApprovalPolicyList.parse(JSON.parse(res.body)).policies.find((p) => p.node_id === GATE)
        ?.version ?? 0
    );
  };
  const putPolicy = async (
    required: number,
    approvers: readonly string[] = [],
    formSchema: Record<string, unknown> | null = null,
    expiresAfter: number | null = null,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        version: await current(),
        required_approvals: required,
        approver_user_ids: approvers,
        form_schema: formSchema,
        expires_after_seconds: expiresAfter,
        ...extra,
      }),
    });
    expect(res.statusCode, res.body).toBe(200);
    return ApprovalPolicy.parse(JSON.parse(res.body));
  };
  const votesOf = async (id: string) =>
    ApprovalVotes.parse(
      JSON.parse(
        (await h.app.inject({ method: 'GET', url: `/approvals/${id}/votes`, headers: AUTH })).body,
      ),
    );
  const statusOf = async (id: string) =>
    (
      await h.db
        .selectFrom('approvals')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).status;

  it('REQ-287: a 2-of-M gate records the first approve as a vote and decides on the second', async () => {
    const [a, b] = [await member(h, 'approver'), await member(h, 'approver')];
    const policy = await putPolicy(2);
    // REQ-790: a demo-token write names its author the way every other version does (D-2621).
    expect(policy.created_by).toBe('demo-token');
    const { approvalId } = await pendingApproval(h);

    const first = await decide(a.headers, approvalId, 'approve', { comment: 'looks fine' });
    expect(first.statusCode, first.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(first.body))).toMatchObject({
      status: 'pending',
      decided_by: null,
      run_status: 'waiting_approval',
    });
    expect(await statusOf(approvalId)).toBe('pending');
    // One person counts once.
    const again = await decide(a.headers, approvalId, 'approve');
    expect(again.statusCode).toBe(409);
    expect(errorOf(again.body).code).toBe('approval_already_decided');

    const second = await decide(b.headers, approvalId, 'approve');
    expect(second.statusCode, second.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(second.body))).toMatchObject({
      status: 'approved',
      decided_by: b.id,
    });
    const votes = await votesOf(approvalId);
    expect(votes).toMatchObject({ policy_version: policy.version, required_approvals: 2 });
    expect(votes.votes.map((v) => [v.user_id, v.comment])).toEqual([
      [a.id, 'looks fine'],
      [b.id, undefined],
    ]);
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['action', 'actor_id'])
      .where('target_id', '=', approvalId)
      .orderBy('occurred_at')
      .execute();
    expect(audit).toEqual([
      { action: 'vote_recorded', actor_id: a.id },
      { action: 'approved', actor_id: b.id },
    ]);
  });

  it('REQ-287: only named approvers decide, a key cannot vote, and one named reject ends the run', async () => {
    const [named, other] = [await member(h, 'approver'), await member(h, 'approver')];
    await putPolicy(1, [named.id]);
    const { approvalId, runId } = await pendingApproval(h);
    const outsider = await decide(other.headers, approvalId, 'approve');
    expect(outsider.statusCode).toBe(403);
    expect(errorOf(outsider.body).message).toBe("Only this gate's named approvers can decide it");
    const demo = await decide(AUTH, approvalId, 'approve');
    expect(demo.statusCode).toBe(403);
    expect(errorOf(demo.body).message).toBe("Only this gate's named approvers can decide it");
    const rejected = await decide(named.headers, approvalId, 'reject', { comment: 'no budget' });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(rejected.body))).toMatchObject({
      status: 'rejected',
      run_status: 'cancelled',
    });
    const run = await h.db
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(run.status).toBe('cancelled');

    // N-of-M counts people, so an API key gets a clear refusal rather than a vote.
    await putPolicy(2);
    const pair = await pendingApproval(h);
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ name: 'policy-decider', scopes: ['approvals:decide'] }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const byKey = await decide({ authorization: `Bearer ${key.key}` }, pair.approvalId, 'approve');
    expect(byKey.statusCode).toBe(403);
    expect(errorOf(byKey.body).message).toBe('This gate needs 2 approvals from signed-in people');
  });

  it('REQ-287: a run keeps the policy version it started under, and a stale write is a 409', async () => {
    const [a] = [await member(h, 'approver')];
    await putPolicy(1);
    const { approvalId } = await pendingApproval(h);
    // A stricter version written after the run started doesn't reach it.
    const stricter = await putPolicy(3);
    expect((await votesOf(approvalId)).required_approvals).toBe(1);
    const res = await decide(a.headers, approvalId, 'approve');
    expect(DecisionResponse.parse(JSON.parse(res.body)).status).toBe('approved');

    const stale = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ version: stricter.version - 1, required_approvals: 1 }),
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body).code).toBe('revision_conflict');
    const tooFew = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        version: stricter.version,
        required_approvals: 2,
        approver_user_ids: [a.id],
      }),
    });
    expect(tooFew.statusCode).toBe(400);
    // Only an approval step of the workflow takes a policy, so a typo can't look set.
    for (const node of ['finace_gate', 'approved_notice']) {
      const wrong = await h.app.inject({
        method: 'PUT',
        url: `/workflows/${EXPENSE}/approval-policies/${node}`,
        headers: { ...AUTH, ...JSON_TYPE },
        payload: JSON.stringify({ version: 0, required_approvals: 1 }),
      });
      expect(wrong.statusCode).toBe(404);
      expect(errorOf(wrong.body).message).toBe(`Workflow ${EXPENSE} has no approval step ${node}`);
    }
    expect(
      (
        await h.app.inject({
          method: 'PUT',
          url: '/workflows/wf_missing/approval-policies/gate',
          headers: { ...AUTH, ...JSON_TYPE },
          payload: JSON.stringify({ version: 0, required_approvals: 1 }),
        })
      ).statusCode,
    ).toBe(404);
  });

  it('REQ-287: the run starter cannot vote, and a cancel leaves votes that no later vote can add to', async () => {
    const starter = await member(h, 'editor');
    const voter = await member(h, 'approver');
    await putPolicy(2);
    const started = await h.app.inject({
      method: 'POST',
      url: `/workflows/${EXPENSE}/trigger`,
      headers: { ...starter.headers, ...JSON_TYPE },
      payload: JSON.stringify({ input: { employee_email: 'dev1@example.com', amount_usd: 250 } }),
    });
    expect(started.statusCode, started.body).toBe(202);
    const { run_id } = TriggerResponse.parse(JSON.parse(started.body));
    const approvalId = `apr_pol_self_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run_id, { approvalId });
    // No-self-approval is checked before a vote is stored, so nothing counts.
    const self = await decide(starter.headers, approvalId, 'approve');
    expect(self.statusCode).toBe(403);
    expect(errorOf(self.body).message).toBe(
      'You started this run, so someone else must decide its approval',
    );
    expect((await votesOf(approvalId)).votes).toEqual([]);

    expect((await decide(voter.headers, approvalId, 'approve')).statusCode).toBe(200);
    const cancelled = await h.app.inject({
      method: 'POST',
      url: `/runs/${run_id}/cancel`,
      headers: { ...AUTH, ...JSON_TYPE },
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(await statusOf(approvalId)).toBe('closed');
    const late = await decide((await member(h, 'approver')).headers, approvalId, 'approve');
    expect(late.statusCode).toBe(409);
    expect(errorOf(late.body).code).toBe('approval_already_decided');
    expect((await votesOf(approvalId)).votes.map((v) => v.user_id)).toEqual([voter.id]);
  });

  const FORM = {
    type: 'object',
    properties: {
      reason: { type: 'string', minLength: 3, maxLength: 200 },
      cost_center: { enum: ['ops', 'eng'] },
    },
    required: ['reason', 'cost_center'],
    additionalProperties: false,
  };

  it("REQ-287: a gate with a form needs answers that match it, and keeps each decider's answers", async () => {
    const [a, b] = [await member(h, 'approver'), await member(h, 'approver')];
    const policy = await putPolicy(2, [], FORM);
    expect(policy.form_schema).toEqual(FORM);
    const { approvalId } = await pendingApproval(h);

    const missing = await decide(a.headers, approvalId, 'approve', { comment: 'fine' });
    expect(missing.statusCode, missing.body).toBe(422);
    expect(errorOf(missing.body)).toMatchObject({
      code: 'input_invalid',
      details: [{ code: 'input_invalid', path: 'form', message: 'is required' }],
    });
    const wrong = await decide(a.headers, approvalId, 'approve', {
      form: { reason: 'travel', cost_center: 'sales' },
    });
    expect(wrong.statusCode, wrong.body).toBe(422);
    expect(errorOf(wrong.body).details).toEqual([
      expect.objectContaining({ code: 'input_invalid', path: 'form.cost_center' }),
    ]);
    // A refused form stores nothing: no vote and no answers.
    expect(await votesOf(approvalId)).toMatchObject({ votes: [], answers: [] });

    const first = await decide(a.headers, approvalId, 'approve', {
      form: { reason: 'client visit', cost_center: 'ops' },
    });
    expect(DecisionResponse.parse(JSON.parse(first.body)).status).toBe('pending');
    // A second approve is refused, and the first answers stay as they were.
    const repeat = await decide(a.headers, approvalId, 'approve', {
      form: { reason: 'changed my mind', cost_center: 'eng' },
    });
    expect(repeat.statusCode).toBe(409);
    expect((await votesOf(approvalId)).answers).toEqual([
      expect.objectContaining({
        author: a.id,
        answers: { reason: 'client visit', cost_center: 'ops' },
      }),
    ]);
    // Open properties still can't store more than the answers cap.
    const huge = await decide(b.headers, approvalId, 'approve', {
      form: { reason: 'r'.repeat(150), cost_center: 'ops', extra: 'x'.repeat(17_000) },
    });
    expect(huge.statusCode, huge.body).toBe(422);
    expect(errorOf(huge.body).details).toEqual([
      expect.objectContaining({ code: 'input_invalid', path: 'form' }),
    ]);
    const second = await decide(b.headers, approvalId, 'approve', {
      form: { reason: 'agreed', cost_center: 'ops' },
    });
    expect(DecisionResponse.parse(JSON.parse(second.body)).status).toBe('approved');
    const votes = await votesOf(approvalId);
    expect(votes.form_schema).toEqual(FORM);
    expect(
      votes.answers.map(({ author, decision, policy_version, answers }) => ({
        author,
        decision,
        policy_version,
        answers,
      })),
    ).toEqual([
      {
        author: a.id,
        decision: 'approved',
        policy_version: policy.version,
        answers: { reason: 'client visit', cost_center: 'ops' },
      },
      {
        author: b.id,
        decision: 'approved',
        policy_version: policy.version,
        answers: { reason: 'agreed', cost_center: 'ops' },
      },
    ]);
  });

  it('REQ-287: a reject fills in the form too, a gate without one refuses a form, and a bad or oversized form_schema is a 422', async () => {
    const before = await current();
    const bad = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        version: before,
        required_approvals: 1,
        form_schema: {
          type: 'object',
          properties: { reason: { type: 'string', pattern: '(a+)+$' } },
        },
      }),
    });
    expect(bad.statusCode, bad.body).toBe(422);
    expect(errorOf(bad.body).code).toBe('invalid_input_schema');
    // 8 KB of compact JSON is the cap, the same as a trigger's input_schema.
    // Long field names, since the grammar allows at most 100 properties.
    const fields = (n: number) =>
      Object.fromEntries(
        Array.from({ length: 90 }, (_, i) => [
          `field_${String(i)}`.padEnd(n, 'x'),
          { type: 'string' },
        ]),
      );
    const props = fields(70);
    const big = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        version: before,
        required_approvals: 1,
        form_schema: { type: 'object', properties: props },
      }),
    });
    expect(big.statusCode, big.body).toBe(422);
    expect(errorOf(big.body).message).toBe('form_schema is at most 8192 bytes of JSON');
    expect(await current()).toBe(before);
    // Just under the cap stores, though jsonb's own text of it is longer.
    const near = fields(68);
    expect(JSON.stringify({ type: 'object', properties: near }).length).toBeLessThan(8192);
    expect(JSON.stringify({ type: 'object', properties: near }).length).toBeGreaterThan(7900);
    await putPolicy(1, [], { type: 'object', properties: near });

    const policy = await putPolicy(1, [], FORM);
    const gated = await pendingApproval(h);
    const bare = await decide(AUTH, gated.approvalId, 'reject');
    expect(bare.statusCode, bare.body).toBe(422);
    expect(errorOf(bare.body).details).toEqual([
      { code: 'input_invalid', path: 'form', message: 'is required' },
    ]);
    const rejected = await decide(AUTH, gated.approvalId, 'reject', {
      form: { reason: 'over budget', cost_center: 'eng' },
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(rejected.body)).status).toBe('rejected');
    expect((await votesOf(gated.approvalId)).answers).toEqual([
      expect.objectContaining({
        author: 'demo-approver',
        decision: 'rejected',
        policy_version: policy.version,
        answers: { reason: 'over budget', cost_center: 'eng' },
      }),
    ]);

    // An open form stores numbers jsonb spells out in full (1e300 is 300 digits there): the cap
    // is the api's, on compact JSON, so the database never turns it into a 500.
    await putPolicy(1, [], { type: 'object' });
    const open = await pendingApproval(h);
    const spelled = await decide(AUTH, open.approvalId, 'approve', {
      form: { big: Array.from({ length: 400 }, () => 1e300) },
    });
    expect(spelled.statusCode, spelled.body).toBe(200);
    expect((await votesOf(open.approvalId)).answers).toHaveLength(1);

    await putPolicy(1);
    const plain = await pendingApproval(h);
    const unasked = await decide(AUTH, plain.approvalId, 'approve', { form: { reason: 'x' } });
    expect(unasked.statusCode, unasked.body).toBe(400);
    expect(errorOf(unasked.body).message).toBe(
      `Approval ${plain.approvalId} has no form to fill in`,
    );
    const approved = await decide(AUTH, plain.approvalId, 'approve');
    expect(DecisionResponse.parse(JSON.parse(approved.body)).status).toBe('approved');
    expect((await votesOf(plain.approvalId)).answers).toEqual([]);
  });

  /** Moves a gate's opening back, so its wait has run out without the test waiting. */
  const openedAgo = (approvalId: string, seconds: number) =>
    // Raw, since created_at is the row's own and the table types keep it out of updates.
    sql`UPDATE approvals SET created_at = now() - make_interval(secs => ${seconds})
        WHERE id = ${approvalId}`.execute(h.db);
  const runRow = (runId: string) =>
    h.db
      .selectFrom('runs')
      .select(['status', 'error'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
  const sweeper = () => {
    if (h.approvalExpiry === undefined) throw new Error('the expiry sweep is not wired');
    return h.approvalExpiry;
  };

  it('REQ-287: the sweep rejects a gate past its wait as the system, and the run ends approval_expired', async () => {
    await putPolicy(1);
    // Started before the wait was set, so it follows the version without one.
    const older = await pendingApproval(h);
    const policy = await putPolicy(1, [], null, 60);
    expect(policy.expires_after_seconds).toBe(60);
    const due = await pendingApproval(h);
    const fresh = await pendingApproval(h);
    await openedAgo(older.approvalId, 3600);
    await openedAgo(due.approvalId, 120);
    await openedAgo(fresh.approvalId, 30);

    expect(await sweeper().sweep()).toBe(1);
    const stored = await h.db
      .selectFrom('approvals')
      .select(['id', 'status', 'decided_by', 'decided_via'])
      .where('id', 'in', [older.approvalId, due.approvalId, fresh.approvalId])
      .orderBy('id')
      .execute();
    expect(stored.find((r) => r.id === due.approvalId)).toMatchObject({
      status: 'rejected',
      decided_by: 'approval-expiry',
      decided_via: null,
    });
    expect(
      stored
        .filter((r) => r.status === 'pending')
        .map((r) => r.id)
        .sort(),
    ).toEqual([older.approvalId, fresh.approvalId].sort());
    expect(await runRow(due.runId)).toMatchObject({
      status: 'cancelled',
      error: { code: 'approval_expired', node_id: GATE },
    });
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['action', 'actor_type', 'channel'])
      .where('target_id', '=', due.approvalId)
      .execute();
    expect(audit).toEqual([{ action: 'expired', actor_type: 'system', channel: 'system' }]);
    const shown = await h.app.inject({
      method: 'GET',
      url: `/approvals/${due.approvalId}`,
      headers: AUTH,
    });
    expect(JSON.parse(shown.body)).toMatchObject({
      status: 'rejected',
      decided_by: 'approval-expiry',
    });
    expect(JSON.parse(shown.body)).not.toHaveProperty('decided_via');
    // Nothing left past its wait: a second pass does nothing.
    expect(await sweeper().sweep()).toBe(0);

    for (const bad of [59, 2_592_001]) {
      const res = await h.app.inject({
        method: 'PUT',
        url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
        headers: { ...AUTH, ...JSON_TYPE },
        payload: JSON.stringify({
          version: await current(),
          required_approvals: 1,
          expires_after_seconds: bad,
        }),
      });
      expect(res.statusCode, String(bad)).toBe(400);
    }
  });

  it('REQ-287: an expiry and a decision at once settle the gate once', async () => {
    // A gate with some votes but not enough still expires, and keeps the votes it had.
    const voter = await member(h, 'approver');
    await putPolicy(2, [], null, 60);
    const partial = await pendingApproval(h);
    expect((await decide(voter.headers, partial.approvalId, 'approve')).statusCode).toBe(200);
    await openedAgo(partial.approvalId, 120);
    expect(await sweeper().sweep()).toBe(1);
    expect((await runRow(partial.runId)).status).toBe('cancelled');
    expect((await votesOf(partial.approvalId)).votes.map((v) => v.user_id)).toEqual([voter.id]);

    await putPolicy(1, [], null, 60);
    // In order, each way: whichever commits first wins and the other finds nothing to do.
    const decidedFirst = await pendingApproval(h);
    await openedAgo(decidedFirst.approvalId, 120);
    expect((await decide(AUTH, decidedFirst.approvalId, 'approve')).statusCode).toBe(200);
    expect(await sweeper().sweep()).toBe(0);
    const expiredFirst = await pendingApproval(h);
    await openedAgo(expiredFirst.approvalId, 120);
    expect(await sweeper().sweep()).toBe(1);
    const late = await decide(AUTH, expiredFirst.approvalId, 'approve');
    expect(late.statusCode).toBe(409);
    expect(errorOf(late.body).code).toBe('approval_already_decided');

    for (let i = 0; i < 5; i += 1) {
      const { approvalId, runId } = await pendingApproval(h);
      await openedAgo(approvalId, 120);
      const [expired, approve] = await Promise.all([
        sweeper().sweep(),
        decide(AUTH, approvalId, 'approve'),
      ]);
      const status = (
        await h.db
          .selectFrom('approvals')
          .select('status')
          .where('id', '=', approvalId)
          .executeTakeFirstOrThrow()
      ).status;
      if (approve.statusCode === 200) {
        expect(expired).toBe(0);
        expect(status).toBe('approved');
        expect((await runRow(runId)).status).not.toBe('cancelled');
      } else {
        expect(approve.statusCode).toBe(409);
        expect(expired).toBe(1);
        expect(status).toBe('rejected');
        expect((await runRow(runId)).status).toBe('cancelled');
      }
    }
  });

  it('REQ-287: two last votes at once decide the gate once', async () => {
    const people = [
      await member(h, 'approver'),
      await member(h, 'approver'),
      await member(h, 'approver'),
    ];
    await putPolicy(2);
    const { approvalId } = await pendingApproval(h);
    const [first, ...rest] = people;
    if (first === undefined) throw new Error('no members');
    expect((await decide(first.headers, approvalId, 'approve')).statusCode).toBe(200);
    const raced = await Promise.all(rest.map((m) => decide(m.headers, approvalId, 'approve')));
    expect(raced.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await statusOf(approvalId)).toBe('approved');
    // The loser's vote rolled back with its refusal.
    expect((await votesOf(approvalId)).votes).toHaveLength(2);
  });

  const escalation = (users: readonly string[], after = 600) => ({
    escalate_after_seconds: after,
    escalation_user_ids: users,
  });
  const auditOf = (approvalId: string) =>
    h.db
      .selectFrom('audit_events')
      .select(['action', 'summary'])
      .where('target_id', '=', approvalId)
      .orderBy('id')
      .execute();

  it('REQ-488: a backup approver may decide only once the gate has escalated, and the audit says so', async () => {
    const [named, backup, other] = [
      await member(h, 'approver'),
      await member(h, 'approver'),
      await member(h, 'approver'),
    ];
    const policy = await putPolicy(1, [named.id], null, 3600, escalation([backup.id]));
    expect(policy).toMatchObject({
      escalate_after_seconds: 600,
      escalation_user_ids: [backup.id],
    });
    const { approvalId, runId } = await pendingApproval(h);
    const early = await decide(backup.headers, approvalId, 'approve');
    expect(early.statusCode).toBe(403);
    expect(errorOf(early.body).message).toBe(
      "Only this gate's named approvers can decide it until it escalates",
    );
    await openedAgo(approvalId, 700);
    const outsider = await decide(other.headers, approvalId, 'approve');
    expect(outsider.statusCode).toBe(403);
    expect(errorOf(outsider.body).message).toBe("Only this gate's named approvers can decide it");
    const late = await decide(backup.headers, approvalId, 'approve', { comment: 'covering' });
    expect(late.statusCode, late.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(late.body)).status).toBe('approved');
    expect(await statusOf(approvalId)).toBe('approved');
    expect((await auditOf(approvalId)).at(-1)).toMatchObject({
      action: 'approved',
      summary: { run_id: runId, escalated: true, comment: 'covering' },
    });
  });

  it('REQ-488: a named approver needs no escalation, and a backup vote counts toward N-of-M', async () => {
    const [a, b, backup] = [
      await member(h, 'approver'),
      await member(h, 'approver'),
      await member(h, 'approver'),
    ];
    await putPolicy(2, [a.id, b.id], null, null, escalation([backup.id], 60));
    const { approvalId } = await pendingApproval(h);
    expect((await decide(a.headers, approvalId, 'approve')).statusCode).toBe(200);
    await openedAgo(approvalId, 120);
    const second = await decide(backup.headers, approvalId, 'approve');
    expect(second.statusCode, second.body).toBe(200);
    expect(await statusOf(approvalId)).toBe('approved');
    const rows = await auditOf(approvalId);
    expect(rows.find((r) => r.action === 'vote_recorded')?.summary).not.toHaveProperty('escalated');
    expect(rows.at(-1)).toMatchObject({ action: 'approved', summary: { escalated: true } });
  });

  it('REQ-488: a backup vote that leaves the gate pending is audited as escalated, and a person on both lists is not', async () => {
    const [a, both, backup] = [
      await member(h, 'approver'),
      await member(h, 'approver'),
      await member(h, 'approver'),
    ];
    await putPolicy(3, [a.id, both.id, 'usr_absent'], null, null, {
      ...escalation([backup.id, both.id], 60),
    });
    const { approvalId } = await pendingApproval(h);
    await openedAgo(approvalId, 60);
    expect((await decide(backup.headers, approvalId, 'approve')).statusCode).toBe(200);
    expect((await decide(both.headers, approvalId, 'approve')).statusCode).toBe(200);
    expect(await statusOf(approvalId)).toBe('pending');
    const votes = (await auditOf(approvalId)).filter((r) => r.action === 'vote_recorded');
    expect(votes.map((r) => JSON.stringify(r.summary).includes('"escalated":true'))).toEqual([
      true,
      false,
    ]);
  });

  it('REQ-488: an escalated gate still expires through the sweep and the run ends approval_expired', async () => {
    const [named, backup] = [await member(h, 'approver'), await member(h, 'approver')];
    await putPolicy(1, [named.id], null, 120, escalation([backup.id], 60));
    const { approvalId, runId } = await pendingApproval(h);
    await openedAgo(approvalId, 200);
    expect(await sweeper().sweep()).toBeGreaterThanOrEqual(1);
    expect(await statusOf(approvalId)).toBe('rejected');
    expect(await runRow(runId)).toMatchObject({
      status: 'cancelled',
      error: { code: 'approval_expired' },
    });
    expect((await decide(backup.headers, approvalId, 'approve')).statusCode).toBe(409);
  });

  it('REQ-488: escalation is refused unless paired, after named approvers, and before expiry', async () => {
    const [named, backup] = [await member(h, 'approver'), await member(h, 'approver')];
    const put = async (body: Record<string, unknown>) =>
      h.app.inject({
        method: 'PUT',
        url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
        headers: { ...AUTH, ...JSON_TYPE },
        payload: JSON.stringify({ version: await current(), required_approvals: 1, ...body }),
      });
    for (const body of [
      { approver_user_ids: [named.id], escalate_after_seconds: 600 },
      { approver_user_ids: [named.id], escalation_user_ids: [backup.id] },
      escalation([backup.id]),
      { approver_user_ids: [named.id], expires_after_seconds: 600, ...escalation([backup.id]) },
      { approver_user_ids: [named.id], ...escalation([backup.id, backup.id]) },
      { approver_user_ids: [named.id], ...escalation([backup.id], 30) },
    ]) {
      const before = await current();
      const res = await put(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(await current()).toBe(before);
    }
    const before = await current();
    await putPolicy(1, [named.id], null, null, escalation([backup.id], 90));
    const listed = await h.app.inject({
      method: 'GET',
      url: `/workflows/${EXPENSE}/approval-policies`,
      headers: AUTH,
    });
    expect(
      ApprovalPolicyList.parse(JSON.parse(listed.body)).policies.find((p) => p.node_id === GATE),
    ).toMatchObject({
      version: before + 1,
      escalate_after_seconds: 90,
      escalation_user_ids: [backup.id],
    });
    const changed = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('action', '=', 'policy_changed')
      .where('target_id', '=', EXPENSE)
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(changed.summary).toMatchObject({
      version: before + 1,
      escalate_after_seconds: 90,
      escalation_user_ids: [backup.id],
    });
    // A version without escalation reads back as never escalating.
    expect(await putPolicy(1, [named.id])).toMatchObject({
      escalate_after_seconds: null,
      escalation_user_ids: [],
    });
  });

  it('REQ-488: without RELAY_WEBHOOKS no reminder sweep runs, since notices go out as deliveries', () => {
    expect(h.approvalExpiry).toBeDefined();
    expect(h.approvalReminders).toBeUndefined();
  });
});

describe('approval policies off (production without RELAY_APPROVAL_POLICIES)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-287: with the flag off a stored policy is ignored and its routes do not exist', async () => {
    await h.db
      .insertInto('approval_policies')
      .values({
        workspace_id: DEFAULT_WORKSPACE_ID,
        workflow_id: EXPENSE,
        node_id: 'finance_gate',
        version: 1,
        required_approvals: 3,
        created_by: 'usr_x',
        form_schema: JSON.stringify({ type: 'object', required: ['reason'] }),
      })
      .execute();
    const a = await member(h, 'approver');
    const { approvalId } = await pendingApproval(h);
    // Without the flag the decision body is REQ-214's, which has no form.
    const withForm = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...a.headers, ...JSON_TYPE },
      payload: JSON.stringify({ form: { reason: 'x' } }),
    });
    expect(withForm.statusCode, withForm.body).toBe(400);
    const res = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...a.headers, ...JSON_TYPE },
    });
    expect(DecisionResponse.parse(JSON.parse(res.body)).status).toBe('approved');
    const routes = await h.app.inject({
      method: 'GET',
      url: `/workflows/${EXPENSE}/approval-policies`,
      headers: AUTH,
    });
    expect(routes.statusCode).toBe(404);
    // Nor does the expiry sweep: without the flag nothing is built to run it.
    expect(h.approvalExpiry).toBeUndefined();
  });
});
