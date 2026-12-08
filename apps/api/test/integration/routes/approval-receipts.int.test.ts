import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalReceiptChain,
  ErrorBody,
  ProductionApproval,
  ProductionDecisionResponse,
  TriggerResponse,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-383 (D-1761, D-1762): context_sha256, Relay-Context-SHA256 and the run's receipt chain.
const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const MESSAGE = 'Expense of $250 from dev1@example.com: Ticket';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

/** Written out by hand from RFC 8785, so the test doesn't reuse the code it checks. */
const expectedContext = (approvalId: string, stepSeq: number) =>
  createHash('sha256')
    .update(
      `{"approval_id":${JSON.stringify(approvalId)},"message":${JSON.stringify(MESSAGE)},` +
        `"step_seq":${String(stepSeq)},"v":1}`,
    )
    .digest('hex');

let h: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [h, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_APPROVAL_RECEIPTS: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  await Promise.all([h.seed(), off.seed(), graded.seed()]);
});
afterAll(async () => {
  await Promise.all([h.close(), off.close(), graded.close()]);
});

let seq = 0;
async function pending(api: ApiHarness): Promise<{ runId: string; approvalId: string }> {
  const res = await api.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
    payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
  });
  expect(res.statusCode, res.body).toBe(202);
  const { run_id } = TriggerResponse.parse(JSON.parse(res.body));
  const approvalId = `apr_rcpt_${String((seq += 1))}`;
  await pauseAtApproval(api.db, run_id, { approvalId });
  return { runId: run_id, approvalId };
}

const decide = (api: ApiHarness, id: string, verb: 'approve' | 'reject', context?: string) =>
  api.app.inject({
    method: 'POST',
    url: `/approvals/${id}/${verb}`,
    headers: {
      ...AUTH,
      ...JSON_TYPE,
      ...(context === undefined ? {} : { 'relay-context-sha256': context }),
    },
  });

const chainOf = async (runId: string, api = h) => {
  const res = await api.app.inject({
    method: 'GET',
    url: `/runs/${runId}/approval-receipts`,
    headers: AUTH,
  });
  return { status: res.statusCode, body: res.body };
};

const runState = (api: ApiHarness, runId: string) =>
  api.db
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.run_id', 'runs.id')
    .select(['runs.status', 'jobs.state'])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow();

describe('approval receipts (REQ-383)', () => {
  it('REQ-383: get, list and decide answers carry the context hash of id, step and message', async () => {
    const { approvalId } = await pending(h);
    const want = expectedContext(approvalId, 1);
    const got = await h.app.inject({
      method: 'GET',
      url: `/approvals/${approvalId}`,
      headers: AUTH,
    });
    expect(ProductionApproval.parse(JSON.parse(got.body)).context_sha256).toBe(want);
    const listed = await h.app.inject({
      method: 'GET',
      url: '/approvals?status=pending',
      headers: AUTH,
    });
    const rows = ProductionApproval.array().parse(JSON.parse(listed.body));
    expect(rows.find((a) => a.id === approvalId)?.context_sha256).toBe(want);
    const decided = await decide(h, approvalId, 'approve', want);
    expect(decided.statusCode, decided.body).toBe(200);
    expect(ProductionDecisionResponse.parse(JSON.parse(decided.body)).context_sha256).toBe(want);
  });

  it('REQ-383: a header that does not match refuses with 409 and the run stays parked on its gate', async () => {
    const { runId, approvalId } = await pending(h);
    const res = await decide(h, approvalId, 'approve', 'f'.repeat(64));
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('approval_context_mismatch');
    expect(await runState(h, runId)).toEqual({ status: 'waiting_approval', state: 'parked' });
    const chain = ApprovalReceiptChain.parse(JSON.parse((await chainOf(runId)).body));
    expect(chain.receipts).toEqual([]);
  });

  it('REQ-383: a malformed header is a 400 with the flag on', async () => {
    const { approvalId } = await pending(h);
    const res = await decide(h, approvalId, 'approve', 'NOT-A-HASH');
    expect(res.statusCode).toBe(400);
    expect(errorOf(res.body).code).toBe('invalid_request');
  });

  it('REQ-383: two gates of one run chain in order, each anchored in its decision audit row', async () => {
    const { runId, approvalId } = await pending(h);
    expect(
      (await decide(h, approvalId, 'approve', expectedContext(approvalId, 1))).statusCode,
    ).toBe(200);
    const second = `${approvalId}_b`;
    // The worker ends the approved gate step before it runs on; stand in for it.
    await h.db
      .updateTable('steps')
      .set({ status: 'succeeded', finished_at: new Date() })
      .where('run_id', '=', runId)
      .where('step_seq', '=', 1)
      .execute();
    await pauseAtApproval(h.db, runId, { approvalId: second, stepSeq: 2 });
    expect((await decide(h, second, 'reject')).statusCode).toBe(200);
    const read = await chainOf(runId);
    expect(read.status, read.body).toBe(200);
    const chain = ApprovalReceiptChain.parse(JSON.parse(read.body));
    expect(chain.chain_consistent).toBe(true);
    expect(chain.broken_at).toBeNull();
    expect(
      chain.receipts.map((r) => [r.chain_index, r.approval_id, r.decision, r.context_verified]),
    ).toEqual([
      [1, approvalId, 'approved', true],
      [2, second, 'rejected', false],
    ]);
    expect(chain.receipts[0]?.prev_receipt_sha256).toBeNull();
    expect(chain.receipts[1]?.prev_receipt_sha256).toBe(chain.receipts[0]?.receipt_sha256);
    expect(chain.receipts[1]?.context_sha256).toBe(expectedContext(second, 2));
    const audits = await h.db
      .selectFrom('audit_events')
      .select(['target_id', 'summary'])
      .where('area', '=', 'approvals')
      .where('target_id', 'in', [approvalId, second])
      .orderBy('target_id')
      .execute();
    expect(audits.map((a) => a.summary)).toEqual([
      expect.objectContaining({
        receipt_sha256: chain.receipts[0]?.receipt_sha256,
        chain_index: 1,
        context_verified: true,
      }),
      expect.objectContaining({
        receipt_sha256: chain.receipts[1]?.receipt_sha256,
        chain_index: 2,
        context_verified: false,
      }),
    ]);
  });

  it('REQ-383: an edited receipt shows the chain inconsistent at that link', async () => {
    const { runId, approvalId } = await pending(h);
    expect((await decide(h, approvalId, 'approve')).statusCode).toBe(200);
    // The api can't change a receipt; the database owner can, and the check sees it.
    await h.db
      .updateTable('approval_receipts')
      .set({ decided_by: 'someone-else' })
      .where('approval_id', '=', approvalId)
      .execute();
    const chain = ApprovalReceiptChain.parse(JSON.parse((await chainOf(runId)).body));
    expect(chain).toMatchObject({ chain_consistent: false, broken_at: 1 });
  });

  it('REQ-383: an unknown run is 404 and a run without decisions has an empty chain', async () => {
    expect((await chainOf('run_00000000000000000000000000')).status).toBe(404);
    const { runId } = await pending(h);
    expect(ApprovalReceiptChain.parse(JSON.parse((await chainOf(runId)).body))).toEqual({
      receipts: [],
      chain_consistent: true,
      broken_at: null,
    });
  });

  it('REQ-383: with the flag off there is no hash, the header is ignored and no chain route exists', async () => {
    const { runId, approvalId } = await pending(off);
    const got = await off.app.inject({
      method: 'GET',
      url: `/approvals/${approvalId}`,
      headers: AUTH,
    });
    expect(JSON.parse(got.body)).not.toHaveProperty('context_sha256');
    expect((await decide(off, approvalId, 'approve', 'f'.repeat(64))).statusCode).toBe(200);
    expect((await chainOf(runId, off)).status).toBe(404);
  });

  it('REQ-383: graded never reads the header, even a malformed one, and writes no receipt', async () => {
    const { approvalId } = await pending(graded);
    const res = await decide(graded, approvalId, 'approve', 'NOT-A-HASH');
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body)).not.toHaveProperty('context_sha256');
    const rows = await graded.db.selectFrom('approval_receipts').select('run_id').execute();
    expect(rows).toEqual([]);
  });
});
