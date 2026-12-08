import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import {
  ApprovalPolicy,
  ApprovalPolicyList,
  TriggerResponse,
  WebhookPayload,
  WebhookWithSecret,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-488 part two, D-1572: reminders and escalation notices for waiting gates, sent as
// run.waiting_approval deliveries to the endpoints that already get the gate's first notice.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 9);
const EXPENSE = 'wf_expense_approval';
const GATE = 'finance_gate';

let h: ApiHarness;
let seq = 0;

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: KEK.toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_APPROVAL_POLICIES: 'true',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const sweeper = () => {
  if (h.approvalReminders === undefined) throw new Error('the reminder sweep is not wired');
  return h.approvalReminders;
};

async function endpoint(body: Record<string, unknown>): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/webhooks',
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
  expect(res.statusCode, res.body).toBe(201);
  return WebhookWithSecret.parse(JSON.parse(res.body)).id;
}

async function putPolicy(extra: Record<string, unknown>) {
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
    payload: JSON.stringify({ version, required_approvals: 1, ...extra }),
  });
}

async function policy(extra: Record<string, unknown>) {
  const res = await putPolicy(extra);
  expect(res.statusCode, res.body).toBe(200);
  return ApprovalPolicy.parse(JSON.parse(res.body));
}

async function pendingGate(): Promise<{ approvalId: string; runId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_rem_${String((seq += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { approvalId, runId: run_id };
}

const openedAgo = (approvalId: string, seconds: number) =>
  sql`UPDATE approvals SET created_at = now() - make_interval(secs => ${seconds})
      WHERE id = ${approvalId}`.execute(h.db);

/** The run's notice deliveries, oldest first. */
async function deliveriesOf(runId: string) {
  const res = await sql<{
    endpoint_id: string;
    event_id: string;
    event_type: string;
    payload: unknown;
  }>`SELECT endpoint_id, event_id, event_type, payload FROM webhook_deliveries
      WHERE payload->'data'->>'run_id' = ${runId} ORDER BY created_at, event_id, endpoint_id`.execute(
    h.db,
  );
  return res.rows.map((r) => ({ ...r, body: WebhookPayload.parse(r.payload) }));
}

const noticesOf = (rows: Awaited<ReturnType<typeof deliveriesOf>>) =>
  rows.map((r) => r.body.data.notice);

describe('approval reminders (production, RELAY_APPROVAL_POLICIES + RELAY_WEBHOOKS)', () => {
  let subscribed: string;
  let failuresOnly: string;
  let otherWorkflow: string;

  beforeAll(async () => {
    subscribed = await endpoint({
      url: 'https://hooks.example.com/approvals',
      event_types: ['run.waiting_approval'],
    });
    failuresOnly = await endpoint({
      url: 'https://hooks.example.com/failures',
      event_types: ['run.failed'],
    });
    const other = await h.db
      .selectFrom('workflows')
      .select('id')
      .where('id', '<>', EXPENSE)
      .orderBy('id')
      .executeTakeFirstOrThrow();
    otherWorkflow = await endpoint({
      url: 'https://hooks.example.com/other',
      event_types: ['run.waiting_approval'],
      workflow_id: other.id,
    });
  });

  it('REQ-488: a reminder goes once per interval to each subscribed endpoint as run.waiting_approval', async () => {
    const saved = await policy({ remind_every_seconds: 300 });
    expect(saved.remind_every_seconds).toBe(300);
    const listed = await h.app.inject({
      method: 'GET',
      url: `/workflows/${EXPENSE}/approval-policies`,
      headers: AUTH,
    });
    expect(
      ApprovalPolicyList.parse(JSON.parse(listed.body)).policies.find((p) => p.node_id === GATE),
    ).toMatchObject({ version: saved.version, remind_every_seconds: 300 });
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('action', '=', 'policy_changed')
      .where('target_id', '=', EXPENSE)
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(audit.summary).toMatchObject({ version: saved.version, remind_every_seconds: 300 });
    const { approvalId, runId } = await pendingGate();

    await openedAgo(approvalId, 200);
    await sweeper().sweep();
    expect(await deliveriesOf(runId)).toEqual([]);

    await openedAgo(approvalId, 310);
    await sweeper().sweep();
    await sweeper().sweep();
    const first = await deliveriesOf(runId);
    expect(first.map((d) => d.endpoint_id)).toEqual([subscribed]);
    expect(first.map((d) => d.endpoint_id)).not.toContain(failuresOnly);
    expect(first.map((d) => d.endpoint_id)).not.toContain(otherWorkflow);
    const [one] = first;
    expect(one?.event_type).toBe('run.waiting_approval');
    expect(one?.event_id).toMatch(/^1-[0-9]+$/);
    expect(one?.body).toMatchObject({
      type: 'run.waiting_approval',
      data: {
        run_id: runId,
        workflow_id: EXPENSE,
        to_status: 'waiting_approval',
        current_node_id: GATE,
        event_id: one?.event_id,
        notice: { kind: 'reminder', number: 1 },
      },
    });
  });

  it('REQ-488: a sweep that missed several reminder times sends only the latest, and stops at 20', async () => {
    await policy({ remind_every_seconds: 300 });
    const { approvalId, runId } = await pendingGate();
    await openedAgo(approvalId, 1_000);
    await sweeper().sweep();
    expect(noticesOf(await deliveriesOf(runId))).toEqual([{ kind: 'reminder', number: 3 }]);

    await openedAgo(approvalId, 300 * 30);
    await sweeper().sweep();
    await openedAgo(approvalId, 300 * 40);
    await sweeper().sweep();
    expect(noticesOf(await deliveriesOf(runId))).toEqual([
      { kind: 'reminder', number: 3 },
      { kind: 'reminder', number: 20 },
    ]);
  });

  it('REQ-488: an escalation sends one notice of its own, apart from the reminders', async () => {
    const backup = 'usr_backup_rem';
    await policy({
      approver_user_ids: ['usr_named_rem'],
      remind_every_seconds: 300,
      escalate_after_seconds: 600,
      escalation_user_ids: [backup],
    });
    const { approvalId, runId } = await pendingGate();
    await openedAgo(approvalId, 400);
    await sweeper().sweep();
    expect(noticesOf(await deliveriesOf(runId))).toEqual([{ kind: 'reminder', number: 1 }]);

    await openedAgo(approvalId, 700);
    await sweeper().sweep();
    await sweeper().sweep();
    const notices = noticesOf(await deliveriesOf(runId));
    expect(notices).toHaveLength(3);
    expect(notices).toEqual(
      expect.arrayContaining([
        { kind: 'reminder', number: 1 },
        { kind: 'reminder', number: 2 },
        { kind: 'escalated' },
      ]),
    );
  });

  it('REQ-488: a policy that escalates without reminders sends no escalation notice', async () => {
    await policy({
      approver_user_ids: ['usr_named_rem'],
      escalate_after_seconds: 600,
      escalation_user_ids: ['usr_backup_rem'],
    });
    const { approvalId, runId } = await pendingGate();
    await openedAgo(approvalId, 700);
    await sweeper().sweep();
    expect(await deliveriesOf(runId)).toEqual([]);
  });

  it('REQ-488: nothing is sent once the gate is decided, past its expiry, or without a reminder policy', async () => {
    await policy({ remind_every_seconds: 300, expires_after_seconds: 900 });
    const decided = await pendingGate();
    const expired = await pendingGate();
    await openedAgo(decided.approvalId, 400);
    const approve = await h.app.inject({
      method: 'POST',
      url: `/approvals/${decided.approvalId}/approve`,
      headers: AUTH,
    });
    expect(approve.statusCode, approve.body).toBe(200);
    await openedAgo(expired.approvalId, 1_000);

    await policy({});
    const quiet = await pendingGate();
    await openedAgo(quiet.approvalId, 10_000);

    await sweeper().sweep();
    for (const g of [decided, expired, quiet]) expect(await deliveriesOf(g.runId)).toEqual([]);
  });

  it('REQ-488: sweeps racing on the same gate send each notice once', async () => {
    await policy({ remind_every_seconds: 300 });
    const { approvalId, runId } = await pendingGate();
    await openedAgo(approvalId, 310);
    await Promise.all([sweeper().sweep(), sweeper().sweep(), sweeper().sweep()]);
    expect(noticesOf(await deliveriesOf(runId))).toEqual([{ kind: 'reminder', number: 1 }]);
    const rows = await h.db
      .selectFrom('approval_notices')
      .select(['kind', 'number'])
      .where('approval_id', '=', approvalId)
      .execute();
    expect(rows).toEqual([{ kind: 'reminder', number: 1 }]);
  });

  it('REQ-488: a notice for a gate with no subscribed endpoint is recorded and not owed again', async () => {
    await policy({ remind_every_seconds: 300 });
    await h.app.inject({
      method: 'PATCH',
      url: `/webhooks/${subscribed}`,
      headers: JSON_AUTH,
      payload: JSON.stringify({ enabled: false }),
    });
    try {
      const { approvalId, runId } = await pendingGate();
      await openedAgo(approvalId, 310);
      expect(await sweeper().sweep()).toBeGreaterThanOrEqual(1);
      expect(await deliveriesOf(runId)).toEqual([]);
      const again = await h.db
        .selectFrom('approval_notices')
        .select('number')
        .where('approval_id', '=', approvalId)
        .execute();
      expect(again).toEqual([{ number: 1 }]);
    } finally {
      await h.app.inject({
        method: 'PATCH',
        url: `/webhooks/${subscribed}`,
        headers: JSON_AUTH,
        payload: JSON.stringify({ enabled: true }),
      });
    }
  });

  it('REQ-488: a reminder interval under five minutes or over thirty days is refused', async () => {
    for (const remind of [299, 2_592_001, 600.5]) {
      const res = await putPolicy({ remind_every_seconds: remind });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect((await policy({ remind_every_seconds: 2_592_000 })).remind_every_seconds).toBe(
      2_592_000,
    );
    expect((await policy({})).remind_every_seconds).toBeNull();
  });
});

describe('approval reminders under graded', () => {
  // Graded refuses RELAY_WEBHOOKS and RELAY_APPROVAL_POLICIES at config load (flag registry).
  it('REQ-488: under graded the reminder sweep is never built', async () => {
    const g = await startApi({ env: { RELAY_PROFILE: 'graded' } });
    try {
      expect(g.approvalReminders).toBeUndefined();
      expect(g.approvalExpiry).toBeUndefined();
    } finally {
      await g.close();
    }
  });
});
