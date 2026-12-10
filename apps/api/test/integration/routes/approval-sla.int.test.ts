import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  ApprovalPolicyList,
  ApprovalSlaResponse,
  ApprovalStatsResponse,
  CreatedApiKey,
  TriggerResponse,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-489, D-1574: approval timing for the inbox (due, overdue, waiting, escalated to) and the
// overview (per-workflow median and p95 time to decision).

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const GATE = 'finance_gate';
let seq = 0;

async function pendingGate(h: ApiHarness) {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_sla_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { approvalId, runId: run_id };
}

const openedAgo = (h: ApiHarness, approvalId: string, seconds: number) =>
  sql`UPDATE approvals SET created_at = now() - make_interval(secs => ${seconds})
      WHERE id = ${approvalId}`.execute(h.db);

/** Sets a decided gate's times outright, so the stats see known durations. */
const decidedAfter = (h: ApiHarness, approvalId: string, seconds: number, by?: string) =>
  sql`UPDATE approvals
         SET created_at = now() - interval '1 day' - make_interval(secs => ${seconds}),
             decided_at = now() - interval '1 day',
             decided_by = coalesce(${by ?? null}, decided_by)
       WHERE id = ${approvalId}`.execute(h.db);

const slaOf = async (h: ApiHarness, headers: Record<string, string> = AUTH) => {
  const res = await h.app.inject({ method: 'GET', url: '/approvals/sla', headers });
  expect(res.statusCode, res.body).toBe(200);
  return ApprovalSlaResponse.parse(JSON.parse(res.body));
};

const statsOf = async (h: ApiHarness, query = '') => {
  const res = await h.app.inject({ method: 'GET', url: `/approvals/stats${query}`, headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return ApprovalStatsResponse.parse(JSON.parse(res.body));
};

describe('approval SLA (production, RELAY_APPROVAL_POLICIES)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_API_KEYS: 'true', RELAY_APPROVAL_POLICIES: 'true' },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const decide = async (approvalId: string, verb: 'approve' | 'reject') => {
    const res = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/${verb}`,
      headers: JSON_AUTH,
      payload: '{}',
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const putPolicy = async (body: Record<string, unknown>) => {
    const list = await h.app.inject({
      method: 'GET',
      url: `/workflows/${EXPENSE}/approval-policies`,
      headers: AUTH,
    });
    const version =
      ApprovalPolicyList.parse(JSON.parse(list.body)).policies.find((p) => p.node_id === GATE)
        ?.version ?? 0;
    const res = await h.app.inject({
      method: 'PUT',
      url: `/workflows/${EXPENSE}/approval-policies/${GATE}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ version, required_approvals: 1, ...body }),
    });
    expect(res.statusCode, res.body).toBe(200);
  };

  it('REQ-489: pending gates come oldest first with waiting time, deadlines from the pinned policy, and overdue once escalated', async () => {
    const plain = await pendingGate(h);
    await putPolicy({
      approver_user_ids: ['usr_named_sla'],
      escalate_after_seconds: 600,
      escalation_user_ids: ['usr_backup_sla'],
      expires_after_seconds: 3_600,
    });
    const early = await pendingGate(h);
    const late = await pendingGate(h);
    await openedAgo(h, plain.approvalId, 5_000);
    await openedAgo(h, early.approvalId, 120);
    await openedAgo(h, late.approvalId, 900);

    const sla = await slaOf(h);
    const byId = new Map(sla.pending.map((g) => [g.approval_id, g]));
    const ids = sla.pending.map((g) => g.approval_id);
    expect(ids.indexOf(plain.approvalId)).toBeLessThan(ids.indexOf(late.approvalId));
    expect(ids.indexOf(late.approvalId)).toBeLessThan(ids.indexOf(early.approvalId));

    // Started before the policy existed, so it follows no version: no deadline, never overdue.
    expect(byId.get(plain.approvalId)).toMatchObject({
      policy: null,
      run_id: plain.runId,
      workflow_id: EXPENSE,
      node_id: GATE,
      due_at: null,
      overdue: false,
      escalates_at: null,
      expires_at: null,
      escalated_to: [],
    });
    expect(byId.get(plain.approvalId)?.waiting_seconds).toBeGreaterThanOrEqual(5_000);

    const e = byId.get(early.approvalId);
    expect(e).toMatchObject({ overdue: false, escalated_to: [] });
    expect(e?.waiting_seconds).toBeGreaterThanOrEqual(120);
    expect(e?.waiting_seconds).toBeLessThan(600);
    expect(e?.due_at).toBe(e?.escalates_at);
    expect(Date.parse(e?.expires_at ?? '') - Date.parse(e?.opened_at ?? '')).toBe(3_600_000);
    expect(Date.parse(e?.escalates_at ?? '') - Date.parse(e?.opened_at ?? '')).toBe(600_000);

    expect(byId.get(late.approvalId)).toMatchObject({
      overdue: true,
      escalated_to: ['usr_backup_sla'],
    });

    // Decided gates leave the list.
    await decide(plain.approvalId, 'approve');
    expect((await slaOf(h)).pending.map((g) => g.approval_id)).not.toContain(plain.approvalId);

    // With only an expiry, the expiry is the deadline.
    await putPolicy({ expires_after_seconds: 7_200 });
    const expiring = await pendingGate(h);
    const g = (await slaOf(h)).pending.find((p) => p.approval_id === expiring.approvalId);
    expect(g?.due_at).toBe(g?.expires_at);
    expect(g?.escalates_at).toBeNull();
    expect(g?.overdue).toBe(false);

    // Past its expiry but not yet ended by the sweep: overdue, with nobody escalated to.
    await openedAgo(h, expiring.approvalId, 8_000);
    const after = await slaOf(h);
    const past = after.pending.find((p) => p.approval_id === expiring.approvalId);
    expect(past).toMatchObject({ overdue: true, escalated_to: [] });
    // `at` is the instant the waits were measured from.
    const measured = (Date.parse(after.at) - Date.parse(past?.opened_at ?? '')) / 1000;
    expect(Math.abs(measured - (past?.waiting_seconds ?? 0))).toBeLessThanOrEqual(1);
    await putPolicy({});
  });

  it('REQ-489: each pending gate names its pinned policy: approvals needed and given, named approvers by email, the assignee rule and the reminder interval', async () => {
    await putPolicy({});
    const before = await pendingGate(h);
    const owner = { id: 'usr_member_sla', email: 'member.sla@example.com' };
    await sql`INSERT INTO users (id, email) VALUES (${owner.id}, ${owner.email}),
                ('usr_gone_sla', 'gone.sla@example.com')`.execute(h.db);
    await sql`INSERT INTO workspace_memberships (workspace_id, user_id, role)
              VALUES ('ws_default', ${owner.id}, 'approver')`.execute(h.db);
    await putPolicy({
      required_approvals: 2,
      approver_user_ids: ['usr_gone_sla', owner.id],
      assignee_input_path: 'employee_email',
      escalate_after_seconds: 600,
      escalation_user_ids: ['usr_backup_sla'],
      remind_every_seconds: 900,
    });
    const gate = await pendingGate(h);
    await sql`INSERT INTO approval_votes (approval_id, workspace_id, user_id, role)
              VALUES (${gate.approvalId}, 'ws_default', ${owner.id}, 'approver')`.execute(h.db);

    const byId = new Map((await slaOf(h)).pending.map((g) => [g.approval_id, g]));
    // Opened before any version with rules applied to it: the empty version 1 still pins.
    expect(byId.get(before.approvalId)?.policy).toMatchObject({
      required_approvals: 1,
      approvals: 0,
      approvers: [],
      assignee_input_path: null,
      remind_every_seconds: null,
    });
    const g = byId.get(gate.approvalId);
    // toMatchObject holds arrays to their exact length, so no approver is missing or extra.
    expect(g?.policy).toMatchObject({
      required_approvals: 2,
      approvals: 1,
      // Policy order. A real user who is not a member of this workspace keeps their id and shows
      // no email, so a policy can't read out another workspace's people.
      approvers: [
        { user_id: 'usr_gone_sla', email: null },
        { user_id: owner.id, email: owner.email },
      ],
      assignee_input_path: 'employee_email',
      remind_every_seconds: 900,
    });
    expect(g?.policy?.version).toBeGreaterThan(byId.get(before.approvalId)?.policy?.version ?? 0);
    // Leave nothing waiting or added for the stats test: this gate needs named approvers, so
    // close it as a cancel would.
    await sql`DELETE FROM approval_votes WHERE approval_id = ${gate.approvalId}`.execute(h.db);
    await sql`UPDATE approvals SET status = 'closed' WHERE id = ${gate.approvalId}`.execute(h.db);
    await decide(before.approvalId, 'approve');
    await sql`DELETE FROM workspace_memberships WHERE user_id = ${owner.id}`.execute(h.db);
    await sql`DELETE FROM users WHERE id IN (${owner.id}, 'usr_gone_sla')`.execute(h.db);
    await putPolicy({});
  });

  it('REQ-489: stats give each workflow its median and p95 time to decision, keeping expiries and old decisions out', async () => {
    await putPolicy({});
    const days = [60, 120, 180, 240, 3_600];
    for (const secs of days) {
      const { approvalId } = await pendingGate(h);
      await decide(approvalId, 'reject');
      await decidedAfter(h, approvalId, secs);
    }
    const expired = await pendingGate(h);
    await decide(expired.approvalId, 'reject');
    await decidedAfter(h, expired.approvalId, 99_999, 'approval-expiry');
    const old = await pendingGate(h);
    await decide(old.approvalId, 'approve');
    await sql`UPDATE approvals SET decided_at = now() - interval '40 days',
                created_at = now() - interval '41 days' WHERE id = ${old.approvalId}`.execute(h.db);

    // Only this test's decisions are in the window: earlier tests decided just now, so push them out.
    await sql`UPDATE approvals SET decided_at = now() - interval '50 days',
                created_at = now() - interval '51 days'
              WHERE status IN ('approved', 'rejected')
                AND decided_at > now() - interval '1 hour'`.execute(h.db);

    const stats = await statsOf(h);
    expect(stats.days).toBe(30);
    const expense = stats.workflows.find((w) => w.workflow_id === EXPENSE);
    expect(expense).toMatchObject({ decided: 5, median_seconds: 180, expired: 1 });
    // percentile_cont over 60..3600: 240 + 0.8 * (3600 - 240).
    expect(expense?.p95_seconds).toBeCloseTo(2_928, 0);
    expect(expense?.pending).toBe(
      (await slaOf(h)).pending.filter((g) => g.workflow_id === EXPENSE).length,
    );

    const wide = await statsOf(h, '?days=45');
    expect(wide.workflows.find((w) => w.workflow_id === EXPENSE)?.decided).toBe(6);
    for (const bad of ['?days=0', '?days=91', '?days=x']) {
      const res = await h.app.inject({
        method: 'GET',
        url: `/approvals/stats${bad}`,
        headers: AUTH,
      });
      expect(res.statusCode, bad).toBe(400);
    }
  });

  it('REQ-489: both reads need approvals:read, and the limit is bounded', async () => {
    const make = async (scopes: string[]) => {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api-keys',
        headers: JSON_AUTH,
        payload: JSON.stringify({ name: `sla-${scopes.join('-')}`, scopes }),
      });
      expect(res.statusCode, res.body).toBe(201);
      return { authorization: `Bearer ${CreatedApiKey.parse(JSON.parse(res.body)).key}` };
    };
    const reader = await make(['approvals:read']);
    const other = await make(['runs:read']);
    expect((await slaOf(h, reader)).pending.length).toBeGreaterThan(0);
    for (const url of ['/approvals/sla', '/approvals/stats']) {
      expect((await h.app.inject({ method: 'GET', url, headers: other })).statusCode, url).toBe(
        403,
      );
    }
    expect(
      (await h.app.inject({ method: 'GET', url: '/approvals/sla?limit=1', headers: AUTH })).body,
    ).toSatisfy((b: string) => ApprovalSlaResponse.parse(JSON.parse(b)).pending.length === 1);
    for (const bad of ['?limit=0', '?limit=201']) {
      const res = await h.app.inject({ method: 'GET', url: `/approvals/sla${bad}`, headers: AUTH });
      expect(res.statusCode, bad).toBe(400);
    }
  });
});

describe('approval SLA without policies, and under graded', () => {
  it('REQ-489: without RELAY_APPROVAL_POLICIES no gate has a deadline; under graded neither route exists', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      await h.seed();
      // A policy row left from when the flag was on: decisions ignore it now, so the SLA does too.
      await sql`INSERT INTO approval_policies (workspace_id, workflow_id, node_id, version,
                  required_approvals, created_by, expires_after_seconds, created_at)
                VALUES ('ws_default', ${EXPENSE}, ${GATE}, 1, 1, 'usr_x', 600, now() - interval '1 hour')`.execute(
        h.db,
      );
      const { approvalId } = await pendingGate(h);
      await openedAgo(h, approvalId, 900);
      const g = (await slaOf(h)).pending.find((p) => p.approval_id === approvalId);
      expect(g).toMatchObject({ due_at: null, overdue: false, expires_at: null, policy: null });
    } finally {
      await h.close();
    }
    const g = await startApi({ env: { RELAY_PROFILE: 'graded' } });
    try {
      for (const url of ['/approvals/sla', '/approvals/stats']) {
        const res = await g.app.inject({ method: 'GET', url, headers: AUTH });
        expect(res.statusCode, url).toBe(404);
      }
    } finally {
      await g.close();
    }
  });
});
