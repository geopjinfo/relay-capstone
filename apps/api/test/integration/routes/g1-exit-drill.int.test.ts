import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditVerifyResult, TriggerResponse } from '@relay/contract';
import { DEFAULT_WORKSPACE_ID, sealAuditEvents } from '@relay/db';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const RUNS = 16;

/** Seals until none of this workspace's rows is left; another file's transaction can delay it. */
async function sealAll(h: ApiHarness): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    await sealAuditEvents(h.db);
    const left = await h.tdb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE workspace_id = $1
          AND tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals
                         WHERE workspace_id = $1)`,
      [DEFAULT_WORKSPACE_ID],
    );
    if (left.rows[0]?.n === 0) return;
    await sleep(25);
  }
  throw new Error('audit rows stayed unsealed');
}

/**
 * The G1 exit drill: cancels and approval decisions race on the same runs while the sealer
 * runs, and the audit chain still verifies end to end afterwards (REQ-214, REQ-215, REQ-215b).
 */
describe('G1 exit drill (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  const post = (url: string, body?: unknown) =>
    h.app.inject({
      method: 'POST',
      url,
      headers: { ...AUTH, ...JSON_TYPE },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  it('REQ-215b, REQ-214: the audit chain verifies after a concurrent cancel and decision load', async () => {
    const pending: { runId: string; approvalId: string }[] = [];
    for (let i = 0; i < RUNS; i += 1) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/hooks/${EXPENSE}`,
        headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
        payload: JSON.stringify({
          employee_email: `drill${String(i)}@example.com`,
          amount_usd: 250,
        }),
      });
      expect(res.statusCode, res.body).toBe(202);
      const { run_id: runId } = TriggerResponse.parse(JSON.parse(res.body));
      const approvalId = `apr_g1_drill_${String(i)}`;
      await pauseAtApproval(h.db, runId, { approvalId });
      pending.push({ runId, approvalId });
    }

    // The sealer keeps running while every run gets a cancel and a decision at the same moment.
    const done = new AbortController();
    const sealer = (async () => {
      while (!done.signal.aborted) {
        await sealAuditEvents(h.db);
        await sleep(5);
      }
    })();
    const results = await Promise.all(
      pending.flatMap(({ runId, approvalId }, i) => [
        post(`/runs/${runId}/cancel`),
        post(`/approvals/${approvalId}/${i % 2 === 0 ? 'approve' : 'reject'}`, {}),
      ]),
    );
    done.abort();
    await sealer;

    // Each request either won its race or lost it cleanly; none failed.
    for (const res of results) expect([200, 202, 409], res.body).toContain(res.statusCode);
    const won = results.filter((r) => r.statusCode < 300).length;
    expect(won).toBeGreaterThanOrEqual(RUNS);

    await sealAll(h);
    const res = await h.app.inject({
      method: 'GET',
      url: '/audit-events/verify?from=2000-01-01T00:00:00Z',
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(200);
    const verify = AuditVerifyResult.parse(JSON.parse(res.body));
    expect(verify).toMatchObject({ status: 'verified', events_unsealed: 0, broken: null });
    // Every request that won wrote its audit row, and every row is in a verified seal.
    expect(verify.events_checked).toBeGreaterThanOrEqual(won);
  });
});
