import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalList,
  ApprovalPage,
  DecisionResponse,
  ErrorBody,
  TriggerResponse,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi();
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
let n = 0;

/** A webhook run of the expense seed, paused at its finance gate. */
async function pausedRun(): Promise<{ runId: string; approvalId: string }> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/hooks/wf_expense_approval',
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_test_${String((n += 1))}`;
  await pauseAtApproval(h.db, run_id, { approvalId });
  return { runId: run_id, approvalId };
}

const decide = (id: string, verb: 'approve' | 'reject', payload?: string) =>
  h.app.inject({
    method: 'POST',
    url: `/approvals/${id}/${verb}`,
    headers: { ...AUTH, ...JSON_TYPE },
    ...(payload === undefined ? {} : { payload }),
  });
const listPending = async () => {
  const res = await h.app.inject({
    method: 'GET',
    url: '/approvals?status=pending',
    headers: AUTH,
  });
  expect(res.statusCode).toBe(200);
  return ApprovalList.parse(JSON.parse(res.body));
};
const state = (runId: string) =>
  h.db
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.run_id', 'runs.id')
    .select(['runs.status', 'runs.error', 'runs.finished_at', 'jobs.state', 'jobs.lease_version'])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow();
const gateStep = (runId: string) =>
  h.db
    .selectFrom('steps')
    .select(['status', 'error', 'finished_at'])
    .where('run_id', '=', runId)
    .executeTakeFirstOrThrow();

describe('approvals', () => {
  it('REQ-016: a paused run is listed as pending with id, run_id, workflow_id and message', async () => {
    const { runId, approvalId } = await pausedRun();
    const listed = (await listPending()).find((a) => a.id === approvalId);
    expect(listed).toMatchObject({
      id: approvalId,
      run_id: runId,
      workflow_id: 'wf_expense_approval',
      node_id: 'finance_gate',
      status: 'pending',
      decided_by: null,
      decided_at: null,
    });
    expect(listed?.message).toContain('$250');
  });

  it('REQ-016, REQ-056: approve with an empty JSON body records the decision and requeues the job', async () => {
    const { runId, approvalId } = await pausedRun();
    const before = await state(runId);
    const res = await decide(approvalId, 'approve');
    expect(res.statusCode).toBe(200);
    const body = DecisionResponse.parse(JSON.parse(res.body));
    expect(body).toMatchObject({ id: approvalId, status: 'approved', decided_by: 'demo-approver' });
    expect(body.decided_at).not.toBeNull();
    // The run stays waiting_approval until a worker's claim moves it to running (SAD 9b).
    expect(body.run_status).toBe('waiting_approval');
    const after = await state(runId);
    expect(after.state).toBe('ready');
    expect(Number(after.lease_version)).toBe(Number(before.lease_version) + 1);
    expect((await listPending()).some((a) => a.id === approvalId)).toBe(false);
  });

  it('REQ-016, REQ-056: reject ends the run cancelled with approval_rejected, the gate step cancelled and the job done', async () => {
    const { runId, approvalId } = await pausedRun();
    const before = await state(runId);
    const res = await decide(approvalId, 'reject', '{}');
    expect(res.statusCode).toBe(200);
    const stored = await h.db
      .selectFrom('approvals')
      .select(['status', 'decided_by', 'decided_at'])
      .where('id', '=', approvalId)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ status: 'rejected', decided_by: 'demo-approver' });
    expect(stored.decided_at).not.toBeNull();
    expect(Number((await state(runId)).lease_version)).toBe(Number(before.lease_version) + 1);
    const body = DecisionResponse.parse(JSON.parse(res.body));
    expect(body).toMatchObject({ status: 'rejected', run_status: 'cancelled' });
    const after = await state(runId);
    expect(after).toMatchObject({ status: 'cancelled', state: 'done' });
    expect(after.error).toMatchObject({ code: 'approval_rejected', node_id: 'finance_gate' });
    expect(after.finished_at).not.toBeNull();
    expect(await gateStep(runId)).toMatchObject({
      status: 'cancelled',
      error: { code: 'approval_rejected' },
    });
  });

  it('REQ-016: a second decision, either way, is 409 and changes nothing', async () => {
    const { runId, approvalId } = await pausedRun();
    expect((await decide(approvalId, 'approve')).statusCode).toBe(200);
    const snapshot = await state(runId);
    for (const verb of ['approve', 'reject'] as const) {
      const res = await decide(approvalId, verb);
      expect(res.statusCode).toBe(409);
      expect(errorOf(res.body).code).toBe('approval_already_decided');
    }
    expect(await state(runId)).toEqual(snapshot);
  });

  it('REQ-016: concurrent double clicks decide once', async () => {
    const { approvalId } = await pausedRun();
    const results = await Promise.all([
      decide(approvalId, 'approve'),
      decide(approvalId, 'approve'),
      decide(approvalId, 'reject'),
    ]);
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409]);
    // The stored rows agree with the one winner.
    const winner = DecisionResponse.parse(
      JSON.parse(results.find((r) => r.statusCode === 200)?.body ?? ''),
    );
    const row = await h.db
      .selectFrom('approvals')
      .select('status')
      .where('id', '=', approvalId)
      .executeTakeFirstOrThrow();
    expect(row.status).toBe(winner.status);
    const after = await state(winner.run_id);
    if (winner.status === 'approved') {
      expect(after).toMatchObject({ status: 'waiting_approval', state: 'ready' });
    } else {
      expect(after).toMatchObject({ status: 'cancelled', state: 'done' });
    }
  });

  it('REQ-024: an unknown approval is 404 on both verbs', async () => {
    for (const verb of ['approve', 'reject'] as const) {
      const res = await decide('apr_nope', verb);
      expect(res.statusCode).toBe(404);
      expect(errorOf(res.body).code).toBe('not_found');
    }
  });

  it('REQ-025, REQ-071: decisions need the token and take no body', async () => {
    const { approvalId } = await pausedRun();
    const noToken = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: JSON_TYPE,
    });
    expect(noToken.statusCode).toBe(401);
    const list = await h.app.inject({ method: 'GET', url: '/approvals' });
    expect(list.statusCode).toBe(401);
    const withBody = await decide(approvalId, 'approve', '{"decided_by":"mallory"}');
    expect(withBody.statusCode).toBe(400);
    // Still pending: the refused call decided nothing.
    expect((await listPending()).some((a) => a.id === approvalId)).toBe(true);
  });

  it('REQ-016: the list filters by status and refuses an unknown one', async () => {
    const { approvalId } = await pausedRun();
    await decide(approvalId, 'reject');
    const rejected = await h.app.inject({
      method: 'GET',
      url: '/approvals?status=rejected',
      headers: AUTH,
    });
    expect(
      ApprovalList.parse(JSON.parse(rejected.body)).every((a) => a.status === 'rejected'),
    ).toBe(true);
    const all = ApprovalList.parse(
      JSON.parse((await h.app.inject({ method: 'GET', url: '/approvals', headers: AUTH })).body),
    );
    expect(all.some((a) => a.id === approvalId)).toBe(true);
    const bad = await h.app.inject({
      method: 'GET',
      url: '/approvals?status=maybe',
      headers: AUTH,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-071: a non-JSON body is 415 and decides nothing', async () => {
    const { approvalId } = await pausedRun();
    const res = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...AUTH, 'content-type': 'text/plain' },
      payload: 'yes',
    });
    expect(res.statusCode).toBe(415);
    expect((await listPending()).some((a) => a.id === approvalId)).toBe(true);
  });

  it('REQ-056: a pending approval whose job is not parked is refused whole, either verb', async () => {
    for (const verb of ['approve', 'reject'] as const) {
      const { runId, approvalId } = await pausedRun();
      // A broken invariant: the job was released while its approval stayed pending.
      await h.db.updateTable('jobs').set({ state: 'ready' }).where('run_id', '=', runId).execute();
      const res = await decide(approvalId, verb);
      expect(res.statusCode).toBe(500);
      expect(errorOf(res.body)).toEqual({ code: 'internal_error', message: 'Internal error' });
      // Rolled back: still pending, the run untouched, the job as it was.
      expect((await listPending()).some((a) => a.id === approvalId)).toBe(true);
      expect(await state(runId)).toMatchObject({ status: 'waiting_approval', state: 'ready' });
    }
  });
});

describe('approvals pages', () => {
  const get = (query: string) =>
    h.app.inject({ method: 'GET', url: `/approvals${query}`, headers: AUTH });
  const pageOf = async (query: string): Promise<ApprovalPage> => {
    const res = await get(query);
    expect(res.statusCode, res.body).toBe(200);
    return ApprovalPage.parse(JSON.parse(res.body));
  };
  const walk = async (base: string): Promise<string[]> => {
    const out: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i += 1) {
      const p: ApprovalPage = await pageOf(`${base}${cursor === null ? '' : `&cursor=${cursor}`}`);
      out.push(...p.approvals.map((a) => a.id));
      cursor = p.next_cursor;
      if (cursor === null) return out;
    }
    throw new Error('pagination did not end');
  };

  it('REQ-225: limit asks for { approvals, next_cursor }, paged in the v1 order', async () => {
    for (let i = 0; i < 3; i += 1) await pausedRun();
    const v1 = (await listPending()).map((a) => a.id);
    expect(v1.length).toBeGreaterThanOrEqual(3);
    expect(await walk('?status=pending&limit=1')).toEqual(v1);
    const all = await walk('?limit=2');
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual(expect.arrayContaining(v1));
    // Without a paging parameter the reply is still the v1 plain list.
    const plain = await get('?status=pending');
    expect(Array.isArray(JSON.parse(plain.body))).toBe(true);
  });

  it('REQ-225: a cursor from another status, another list or nowhere is a 400', async () => {
    await pausedRun();
    await pausedRun();
    const first = await pageOf('?status=pending&limit=1');
    expect(first.next_cursor).not.toBeNull();
    const workflowsCursor = Buffer.from(
      JSON.stringify(['workflows', '2026-11-01T10:00:00.000000Z', 'wf_x']),
    ).toString('base64url');
    for (const query of [
      `?status=approved&cursor=${first.next_cursor ?? ''}`,
      `?cursor=${first.next_cursor ?? ''}`,
      `?cursor=${workflowsCursor}`,
      '?cursor=***',
      '?limit=0',
      '?limit=201',
    ]) {
      const res = await get(query);
      expect(res.statusCode, query).toBe(400);
      expect(errorOf(res.body).code).toBe('invalid_request');
    }
  });
});
