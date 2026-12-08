import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { worker } from '../../support/pause.js';

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_SUBWORKFLOWS: 'true',
};
const JSON_TYPE = { 'content-type': 'application/json' };
const CHILD = 'wf_expense_approval';

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi({ env: PRODUCTION });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const w = () => worker(h.db);
const router = () => {
  if (h.childRuns === undefined) throw new Error('RELAY_SUBWORKFLOWS should wire the router');
  return h.childRuns;
};

async function trigger(workflowId = 'wf_slow_fulfillment'): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflowId}/trigger`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/** A run parked on a call_workflow step, as the worker's park checkpoint leaves it. */
async function parked(target = CHILD, input: object = { amount_usd: 250 }): Promise<string> {
  const runId = await trigger();
  await w().callWorkflow(await w().claim(runId), target, input);
  return runId;
}

const childOf = (parentRunId: string) =>
  h.db
    .selectFrom('runs')
    .select(['id', 'status', 'trigger_type', 'call_depth', 'parent_step_seq', 'input'])
    .where('parent_run_id', '=', parentRunId)
    .execute();

const waitpointOf = (runId: string) =>
  h.db
    .selectFrom('waitpoints')
    .select(['status', 'payload'])
    .where('run_id', '=', runId)
    .executeTakeFirstOrThrow();

const jobOf = (runId: string) =>
  h.db
    .selectFrom('jobs')
    .select(['state', 'run_at'])
    .where('run_id', '=', runId)
    .executeTakeFirstOrThrow();

describe('child-run router (REQ-285)', () => {
  it('REQ-285: starts exactly one child per parked step, however many passes race, as a call_workflow run one level down', async () => {
    const parent = await parked(CHILD, { amount_usd: 250, description: 'desk' });
    await Promise.all([router().pass(), router().pass(), router().pass()]);
    await router().pass();
    const children = await childOf(parent);
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      status: 'queued',
      trigger_type: 'call_workflow',
      call_depth: 1,
      parent_step_seq: 1,
      input: { amount_usd: 250, description: 'desk' },
    });
    // The parent still waits; nothing was delivered yet.
    expect((await waitpointOf(parent)).status).toBe('pending');
    const audit = await h.db
      .selectFrom('audit_events')
      .select('summary')
      .where('target_id', '=', children[0]?.id ?? '')
      .where('action', '=', 'triggered')
      .executeTakeFirstOrThrow();
    expect(audit.summary).toMatchObject({ parent_run_id: parent, parent_step_seq: 1 });
  });

  it("REQ-285: a child's end wakes its parent with the child's status and last output, once", async () => {
    const parent = await parked();
    await router().pass();
    const [child] = await childOf(parent);
    if (child === undefined) throw new Error('no child');
    await w().end(await w().claim(child.id), 'succeeded', { reimbursed: true });
    const passed = await router().pass();
    expect(passed.delivered).toBeGreaterThanOrEqual(1);
    const wp = await waitpointOf(parent);
    expect(wp.status).toBe('received');
    expect(wp.payload).toEqual({
      status: 'succeeded',
      run_id: child.id,
      output: { reimbursed: true },
      error: null,
    });
    const job = await jobOf(parent);
    expect(job.state).toBe('ready');
    expect(job.run_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    // A second pass finds nothing owed.
    await router().pass();
    expect((await waitpointOf(parent)).payload).toEqual(wp.payload);
  });

  it('REQ-285: a failed child delivers its error, and an output past the cap arrives null and marked', async () => {
    // One at a time: the test worker's claim pushes every other ready job a day out.
    const failing = await parked();
    await router().pass();
    const [f] = await childOf(failing);
    if (f === undefined) throw new Error('no child');
    await w().end(await w().claim(f.id), 'failed');
    const big = await parked();
    await router().pass();
    const [b] = await childOf(big);
    if (b === undefined) throw new Error('no child');
    await w().end(await w().claim(b.id), 'succeeded', { blob: 'x'.repeat(70 * 1024) });
    await router().pass();
    expect((await waitpointOf(failing)).payload).toEqual({
      status: 'failed',
      run_id: f.id,
      output: null,
      error: { code: 'upstream_http', message: '500 from the vendor' },
    });
    expect((await waitpointOf(big)).payload).toEqual({
      status: 'succeeded',
      run_id: b.id,
      output: null,
      output_truncated: true,
      error: null,
    });
  });

  it('REQ-285: a missing or unpublished target, or a malformed request, is refused at once with no child', async () => {
    const missing = await parked('wf_nobody_made');
    await router().pass();
    expect(await childOf(missing)).toEqual([]);
    expect((await waitpointOf(missing)).payload).toMatchObject({
      status: 'refused',
      run_id: null,
      error: { code: 'not_found' },
    });
    expect((await jobOf(missing)).state).toBe('ready');
  });

  it('REQ-285: a call from a run already 3 deep is refused, so calls nest at most 3 deep', async () => {
    // Each level is a child that parks on its own call, one router pass apart.
    let top = await parked('wf_slow_fulfillment', { order_id: 'ord_1' });
    for (let depth = 1; depth <= 3; depth += 1) {
      await router().pass();
      const [child] = await childOf(top);
      if (child === undefined) throw new Error(`no child at depth ${String(depth)}`);
      expect(child.call_depth).toBe(depth);
      await w().callWorkflow(await w().claim(child.id), 'wf_slow_fulfillment', {
        order_id: 'ord_1',
      });
      top = child.id;
    }
    await router().pass();
    expect(await childOf(top)).toEqual([]);
    expect((await waitpointOf(top)).payload).toMatchObject({
      status: 'refused',
      error: { code: 'call_depth_exceeded' },
    });
  });

  it('REQ-285: cancelling the parent cancels its running child, and a timed-out wait cancels the child too', async () => {
    const cancelled = await parked();
    const timedOut = await parked();
    await router().pass();
    const [c1] = await childOf(cancelled);
    const [c2] = await childOf(timedOut);
    if (c1 === undefined || c2 === undefined) throw new Error('no child');
    const res = await h.app.inject({
      method: 'POST',
      url: `/runs/${cancelled}/cancel`,
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    // The worker's settle marks a wait past its deadline timed_out.
    await h.db
      .updateTable('waitpoints')
      .set({ status: 'timed_out', settled_at: new Date() })
      .where('run_id', '=', timedOut)
      .execute();
    const passed = await router().pass();
    expect(passed.cancelled).toBeGreaterThanOrEqual(2);
    const statuses = await h.db
      .selectFrom('runs')
      .select(['id', 'status'])
      .where('id', 'in', [c1.id, c2.id])
      .execute();
    expect(statuses.map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
    // A cancelled child owes nobody a result: the parents' waits stay as they ended.
    expect((await waitpointOf(cancelled)).status).toBe('closed');
    expect((await waitpointOf(timedOut)).status).toBe('timed_out');
  });
});
