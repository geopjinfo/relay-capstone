import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DecisionResponse,
  DemoRunList,
  DemoVisitor,
  DemoWorkflowList,
  ErrorBody,
  Run,
  TriggerResponse,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-486 part one, D-1454: the hosted trial's open /demo api. A visitor token starts only the
// allowed workflows under its limits, and reads and decides only the runs it started.
const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

let h: ApiHarness;
let seq = 0;
let address = 0;

/** A visitor from its own address, so the per-address limit is only met where a test means it. */
async function visitor(ip = `198.51.100.${String((address += 1))}`): Promise<DemoVisitor> {
  const res = await h.app.inject({ method: 'POST', url: '/demo/visitors', remoteAddress: ip });
  expect(res.statusCode, res.body).toBe(201);
  expect(res.headers['cache-control']).toBe('no-store');
  return DemoVisitor.parse(JSON.parse(res.body));
}

const bearer = (v: DemoVisitor) => ({ authorization: `Bearer ${v.token}` });

const start = (v: DemoVisitor, workflowId = EXPENSE, input: object = { amount_usd: 250 }) =>
  h.app.inject({
    method: 'POST',
    url: '/demo/runs',
    headers: { ...bearer(v), ...JSON_TYPE },
    payload: JSON.stringify({ workflow_id: workflowId, input }),
  });

async function started(v: DemoVisitor): Promise<string> {
  const res = await start(v);
  expect(res.statusCode, res.body).toBe(202);
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_HOSTED_DEMO: 'true',
      RELAY_DEMO_WORKFLOWS: `${EXPENSE},wf_support_triage,wf_not_seeded`,
      RELAY_DEMO_STARTS_PER_HOUR: '3',
      RELAY_DEMO_ACTIVE_RUNS: '30',
      RELAY_DEMO_VISITORS_PER_HOUR: '2',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

describe('/demo (production, RELAY_HOSTED_DEMO on)', () => {
  it('REQ-486: a visitor gets a token once; only its hash is stored, and it expires in a day', async () => {
    const v = await visitor();
    expect(v.token).toMatch(/^rdv_[A-Za-z0-9_-]{43}$/);
    const ms = Date.parse(v.expires_at) - Date.now();
    expect(ms).toBeGreaterThan(23 * 3_600_000);
    expect(ms).toBeLessThanOrEqual(24 * 3_600_000);
    const rows = await h.db
      .selectFrom('demo_visitors')
      .select('token_hash')
      .where('id', '=', v.visitor_id)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash.toString('utf8')).not.toContain(v.token);
  });

  it('REQ-486: an address gets a few visitors an hour, then 429 with Retry-After', async () => {
    const ip = '203.0.113.7';
    await visitor(ip);
    await visitor(ip);
    const res = await h.app.inject({ method: 'POST', url: '/demo/visitors', remoteAddress: ip });
    expect(res.statusCode).toBe(429);
    expect(errorOf(res.body).code).toBe('rate_limited');
    expect(res.headers['retry-after']).toBe('3600');
  });

  it('REQ-486: every other /demo route needs a live visitor token, and nothing else will do', async () => {
    for (const headers of [
      {},
      AUTH,
      { authorization: 'Bearer rdv_short' },
      { authorization: `Bearer rdv_${'A'.repeat(43)}` },
    ]) {
      const res = await h.app.inject({ method: 'GET', url: '/demo/workflows', headers });
      expect(res.statusCode).toBe(401);
      expect(errorOf(res.body).code).toBe('unauthorized');
    }
    const v = await visitor();
    await h.tdb.pool.query(
      `UPDATE demo_visitors SET created_at = now() - interval '2 days',
         expires_at = now() - interval '1 second' WHERE id = $1`,
      [v.visitor_id],
    );
    const expired = await h.app.inject({ method: 'GET', url: '/demo/runs', headers: bearer(v) });
    expect(expired.statusCode).toBe(401);
  });

  it('REQ-585: without RELAY_RECOVERY the trial offers no recovery', async () => {
    const v = await visitor();
    const runId = await started(v);
    for (const method of ['GET', 'POST'] as const) {
      const res = await h.app.inject({
        method,
        url: `/demo/runs/${runId}/recover`,
        headers: { ...bearer(v), ...(method === 'POST' ? JSON_TYPE : {}) },
        ...(method === 'POST' ? { payload: JSON.stringify({ confirm: true }) } : {}),
      });
      expect(res.statusCode, `${method} ${res.body}`).toBe(404);
      expect(errorOf(res.body).code).toBe('not_found');
    }
    // A registered route would answer 413 to this body before any handler could say 404.
    const big = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${runId}/recover`,
      headers: { ...bearer(v), ...JSON_TYPE },
      payload: JSON.stringify({ confirm: true, pad: 'x'.repeat(4096) }),
    });
    expect(big.statusCode, big.body).toBe(404);
  });

  it('REQ-486: the platform never accepts a visitor token', async () => {
    const v = await visitor();
    for (const url of ['/runs', '/workflows', '/approvals?status=pending']) {
      const res = await h.app.inject({ method: 'GET', url, headers: bearer(v) });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('REQ-486: a visitor sees only the allowed workflows that are published', async () => {
    const v = await visitor();
    const res = await h.app.inject({ method: 'GET', url: '/demo/workflows', headers: bearer(v) });
    expect(res.statusCode).toBe(200);
    const ids = DemoWorkflowList.parse(JSON.parse(res.body)).workflows.map((w) => w.workflow_id);
    expect(ids).toEqual([EXPENSE, 'wf_support_triage']);
  });

  it('REQ-486: a visitor starts only allowed workflows, and its hourly limit answers 429', async () => {
    const v = await visitor();
    const refused = await start(v, 'wf_runaway');
    expect(refused.statusCode).toBe(404);
    expect(errorOf(refused.body).code).toBe('not_found');
    await started(v);
    await started(v);
    await started(v);
    const over = await start(v);
    expect(over.statusCode).toBe(429);
    expect(errorOf(over.body).code).toBe('rate_limited');
    expect(over.headers['retry-after']).toBe('3600');
    // Another visitor has its own limit.
    await started(await visitor());
  });

  it('REQ-486: a visitor lists and reads only its own runs; another visitor gets 404', async () => {
    const a = await visitor();
    const b = await visitor();
    const first = await started(a);
    const second = await started(a);
    const theirs = await started(b);
    const list = await h.app.inject({ method: 'GET', url: '/demo/runs', headers: bearer(a) });
    expect(list.statusCode).toBe(200);
    expect(DemoRunList.parse(JSON.parse(list.body)).runs.map((r) => r.run_id)).toEqual([
      second,
      first,
    ]);
    const own = await h.app.inject({
      method: 'GET',
      url: `/demo/runs/${first}`,
      headers: bearer(a),
    });
    expect(own.statusCode).toBe(200);
    expect(Run.parse(JSON.parse(own.body))).toMatchObject({ run_id: first, workflow_id: EXPENSE });
    for (const runId of [theirs, 'run_missing']) {
      const res = await h.app.inject({
        method: 'GET',
        url: `/demo/runs/${runId}`,
        headers: bearer(a),
      });
      expect(res.statusCode).toBe(404);
      expect(errorOf(res.body).code).toBe('not_found');
    }
  });

  it('REQ-486: a visitor approves or rejects only its own waiting run, as the demo approver', async () => {
    const a = await visitor();
    const b = await visitor();
    // Paused one at a time: the test claim pushes every other ready job a day out.
    const approveMe = await started(a);
    await pauseAtApproval(h.db, approveMe, { approvalId: `apr_demo_${String((seq += 1))}` });
    const rejectMe = await started(a);
    await pauseAtApproval(h.db, rejectMe, { approvalId: `apr_demo_${String((seq += 1))}` });

    const notYours = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${approveMe}/approve`,
      headers: bearer(b),
    });
    expect(notYours.statusCode).toBe(404);

    const approved = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${approveMe}/approve`,
      headers: bearer(a),
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(approved.body))).toMatchObject({
      run_id: approveMe,
      status: 'approved',
      decided_by: 'demo-approver',
    });
    const again = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${approveMe}/approve`,
      headers: bearer(a),
    });
    expect(again.statusCode).toBe(409);

    const rejected = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${rejectMe}/reject`,
      headers: bearer(a),
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(DecisionResponse.parse(JSON.parse(rejected.body)).status).toBe('rejected');
  });

  it('REQ-486: a run not waiting on an approval answers 409', async () => {
    const v = await visitor();
    const run = await started(v);
    const res = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${run}/approve`,
      headers: bearer(v),
    });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('approval_already_decided');
  });

  it('REQ-486: starts and decisions are audited as the system with the request id', async () => {
    const v = await visitor();
    const run = await started(v);
    const approvalId = `apr_demo_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run, { approvalId });
    const decided = await h.app.inject({
      method: 'POST',
      url: `/demo/runs/${run}/approve`,
      headers: { ...bearer(v), 'x-request-id': 'req-demo-audit' },
    });
    expect(decided.statusCode, decided.body).toBe(200);
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['actor_type', 'actor_id', 'channel', 'request_id', 'target_id'])
      .where('target_id', 'in', [run, approvalId])
      .execute();
    expect(rows.map((r) => r.target_id).sort()).toEqual([approvalId, run].sort());
    for (const r of rows) {
      expect(r).toMatchObject({ actor_type: 'system', actor_id: null, channel: 'api' });
      expect(r.request_id).not.toBeNull();
    }
    expect(rows.find((r) => r.target_id === approvalId)?.request_id).toBe('req-demo-audit');
  });

  it('REQ-486: a run input over 16 KiB is refused with 413', async () => {
    const res = await start(await visitor(), EXPENSE, { note: 'x'.repeat(17 * 1_024) });
    expect(res.statusCode).toBe(413);
  });

  it('REQ-486: addresses in one IPv6 /64 share the per-address limit', async () => {
    await visitor('2001:db8:5:6::1');
    await visitor('2001:db8:5:6::2');
    const res = await h.app.inject({
      method: 'POST',
      url: '/demo/visitors',
      remoteAddress: '2001:db8:5:6:ffff::3',
    });
    expect(res.statusCode).toBe(429);
  });

  it('REQ-486: a hosted trial has no webhooks, even with the seeded public secret', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: `/hooks/${EXPENSE}`,
      headers: { 'x-relay-secret': 'whsec_expense_774', ...JSON_TYPE },
      payload: JSON.stringify({ amount_usd: 250 }),
    });
    expect(res.statusCode).toBe(404);
  });

  it('REQ-486: the sweep cancels then erases the runs of an expired visitor, then the visitor', async () => {
    const sweep = h.demoSweep;
    if (sweep === undefined) throw new Error('the harness built no demo sweep');
    const gone = await visitor();
    const live = await visitor();
    const queued = await started(gone);
    const parked = await started(gone);
    await pauseAtApproval(h.db, parked, { approvalId: `apr_demo_${String((seq += 1))}` });
    const kept = await started(live);
    await h.tdb.pool.query(
      `UPDATE demo_visitors SET created_at = now() - interval '2 days',
         expires_at = now() - interval '1 hour' WHERE id = $1`,
      [gone.visitor_id],
    );
    const statusOf = async (id: string) =>
      (await h.db.selectFrom('runs').select('status').where('id', '=', id).executeTakeFirst())
        ?.status ?? null;

    const audits = async () =>
      (
        await h.db
          .selectFrom('audit_events')
          .select('summary')
          .where('action', '=', 'demo_sweep')
          .orderBy('id')
          .execute()
      ).map((r) => r.summary);
    const first = await sweep.sweep();
    expect(first).toEqual({ cancelled: 2, erased: 0, visitors: 0 });
    expect(await statusOf(queued)).toBe('cancelled');
    expect(await statusOf(parked)).toBe('cancelled');

    const second = await sweep.sweep();
    expect(second).toEqual({ cancelled: 0, erased: 2, visitors: 1 });
    expect(await statusOf(queued)).toBeNull();
    expect(await statusOf(parked)).toBeNull();
    const left = await h.db
      .selectFrom('demo_visitors')
      .select('id')
      .where('id', 'in', [gone.visitor_id, live.visitor_id])
      .execute();
    expect(left.map((r) => r.id)).toEqual([live.visitor_id]);
    // A live visitor's run is never touched.
    expect(await statusOf(kept)).toBe('queued');
    // One audit row per pass that changed something, and none for a pass with nothing to do.
    expect(await audits()).toEqual([
      { cancelled: 2, erased: 0, visitors: 0 },
      { cancelled: 0, erased: 2, visitors: 1 },
    ]);
    expect(await sweep.sweep()).toEqual({ cancelled: 0, erased: 0, visitors: 0 });
    expect(await audits()).toHaveLength(2);
  });

  it('REQ-486: past the cap on queued and running demo runs a start answers 503 queue_full', async () => {
    const active = async () =>
      Number(
        (
          await h.db
            .selectFrom('demo_runs as d')
            .innerJoin('runs as r', 'r.id', 'd.run_id')
            .select((eb) => eb.fn.countAll<string>().as('n'))
            .where('r.status', 'in', ['queued', 'running'])
            .executeTakeFirstOrThrow()
        ).n,
      );
    while ((await active()) < 30) await started(await visitor());
    const res = await start(await visitor());
    expect(res.statusCode).toBe(503);
    expect(errorOf(res.body).code).toBe('queue_full');
    expect(res.headers['retry-after']).toBe('60');
  });
});

describe('/demo with RELAY_HOSTED_DEMO off', () => {
  it('REQ-486: production serves no /demo route by default', async () => {
    const off = await startApi({ env: { RELAY_PROFILE: 'production' }, database: h.tdb });
    try {
      const res = await off.app.inject({ method: 'POST', url: '/demo/visitors' });
      expect(res.statusCode).toBe(404);
      expect(off.demoSweep).toBeUndefined();
      // Webhooks stay where the trial is off.
      const hook = await off.app.inject({
        method: 'POST',
        url: `/hooks/${EXPENSE}`,
        headers: { 'x-relay-secret': 'whsec_expense_774', ...JSON_TYPE },
        payload: JSON.stringify({ amount_usd: 250 }),
      });
      expect(hook.statusCode, hook.body).toBe(202);
    } finally {
      await off.close();
    }
  });
});
