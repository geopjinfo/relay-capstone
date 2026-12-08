import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProductionRunResponse, TriggerResponse } from '@relay/contract';
import { sql } from 'kysely';
import { createChildRunRepository } from '@relay/db';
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

const callers = new Map<string, string>();

/** A published workflow whose only step calls `target`, as publish checks it. */
async function callerOf(target: string): Promise<string> {
  const known = callers.get(target);
  if (known !== undefined) return known;
  const id = target === 'self' ? 'wf_calls_self' : `wf_calls_${String(callers.size + 1)}`;
  const created = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({
      id,
      name: id,
      trigger: { type: 'manual' },
      entry: 'call',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'call',
          type: 'call_workflow',
          params: { workflow_id: target === 'self' ? id : target, timeout_seconds: 600 },
          next: null,
        },
      ],
    }),
  });
  expect(created.statusCode, created.body).toBe(201);
  const published = await h.app.inject({
    method: 'POST',
    url: `/workflows/${id}/publish`,
    headers: AUTH,
  });
  expect(published.statusCode, published.body).toBe(200);
  callers.set(target, id);
  return id;
}

async function trigger(workflowId: string): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflowId}/trigger`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

/**
 * A run of a workflow that calls `target`, parked on its step as the worker's checkpoint leaves
 * it. `sent` is what the worker wrote, which a test can make disagree with the snapshot.
 */
async function parked(
  target = CHILD,
  input: object = { amount_usd: 250 },
  sent: string = target,
): Promise<string> {
  const runId = await trigger(await callerOf(target));
  await w().callWorkflow(await w().claim(runId), sent, input);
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
    // A losing insert never wrote a queued event for a run that doesn't exist.
    const phantom = await sql<{ run_id: string }>`
      SELECT e.run_id FROM run_events e WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = e.run_id)
    `.execute(h.db);
    expect(phantom.rows).toEqual([]);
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

  it("REQ-285: a run's trace links its child runs, and each child links back to its step", async () => {
    const parent = await parked();
    await router().pass();
    const [child] = await childOf(parent);
    if (child === undefined) throw new Error('no child');
    const read = async (runId: string) => {
      const res = await h.app.inject({
        method: 'GET',
        url: `/runs/${runId}?steps=summary`,
        headers: AUTH,
      });
      expect(res.statusCode, res.body).toBe(200);
      return ProductionRunResponse.parse(JSON.parse(res.body));
    };
    const up = await read(parent);
    expect(up.child_runs).toEqual([
      { run_id: child.id, step_seq: 1, workflow_id: CHILD, status: 'queued' },
    ]);
    expect(up.parent_run).toBeUndefined();
    const down = await read(child.id);
    expect(down.parent_run).toEqual({ run_id: parent, step_seq: 1 });
    expect(down.child_runs).toBeUndefined();
  });

  it('REQ-285: the links stay in their workspace, and an api without the flag, or graded, answers none', async () => {
    const parent = await parked();
    await router().pass();
    const [child] = await childOf(parent);
    if (child === undefined) throw new Error('no child');
    const elsewhere = createChildRunRepository(h.db, { workspaceId: 'ws_elsewhere' });
    expect(await elsewhere.childrenOf(parent)).toEqual([]);
    expect(await elsewhere.parentOf(child.id)).toBeNull();
    for (const env of [{ RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' }, {}]) {
      const other = await startApi({ env, database: h.tdb });
      try {
        for (const runId of [parent, child.id]) {
          const res = await other.app.inject({
            method: 'GET',
            url: `/runs/${runId}`,
            headers: AUTH,
          });
          expect(res.statusCode, res.body).toBe(200);
          const body: unknown = JSON.parse(res.body);
          expect(body).not.toHaveProperty('parent_run');
          expect(body).not.toHaveProperty('child_runs');
        }
      } finally {
        await other.close();
      }
    }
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

  it('REQ-285: a missing or unpublished target, or a request the snapshot does not back, is refused at once with no child', async () => {
    const draft = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        id: 'wf_child_draft',
        name: 'Draft child',
        trigger: { type: 'manual' },
        entry: 'only',
        limits: { max_steps: 5 },
        nodes: [{ id: 'only', type: 'delay', params: { seconds: 1 }, next: null }],
      }),
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const missing = await parked('wf_nobody_made');
    await router().pass();
    const unpublished = await parked('wf_child_draft');
    await router().pass();
    // The worker's request names another workflow than the parent's snapshot does.
    const forged = await parked(CHILD, { amount_usd: 1 }, 'wf_slow_fulfillment');
    await router().pass();
    for (const [runId, code] of [
      [missing, 'not_found'],
      [unpublished, 'workflow_not_published'],
      [forged, 'invalid_request'],
    ] as const) {
      expect(await childOf(runId)).toEqual([]);
      expect((await waitpointOf(runId)).payload).toMatchObject({
        status: 'refused',
        run_id: null,
        error: { code },
      });
      expect((await jobOf(runId)).state).toBe('ready');
    }
    expect(await childOf(forged)).toEqual([]);
    const slow = await h.db
      .selectFrom('runs')
      .select('id')
      .where('workflow_id', '=', 'wf_slow_fulfillment')
      .where('trigger_type', '=', 'call_workflow')
      .execute();
    expect(slow).toEqual([]);
  });

  it('REQ-285: a malformed request is refused, and a wait already past its deadline starts no child', async () => {
    const malformed = await parked();
    await h.db
      .updateTable('waitpoints')
      .set({ request: JSON.stringify({ workflow_id: 'bad id!', input: [] }) })
      .where('run_id', '=', malformed)
      .execute();
    await router().pass();
    expect(await childOf(malformed)).toEqual([]);
    expect((await waitpointOf(malformed)).payload).toMatchObject({
      status: 'refused',
      error: { code: 'invalid_request' },
    });
    const late = await parked();
    await h.db
      .updateTable('waitpoints')
      .set({ deadline_at: new Date(Date.now() - 1000) })
      .where('run_id', '=', late)
      .execute();
    await router().pass();
    expect(await childOf(late)).toEqual([]);
    // The worker's settle times it out; the router leaves it alone.
    expect((await waitpointOf(late)).status).toBe('pending');
  });

  it('REQ-285: a call from a run already 3 deep is refused, so calls nest at most 3 deep', async () => {
    // Each level is a child that parks on its own call, one router pass apart.
    // The workflow calls itself, which is allowed within the depth.
    let top = await parked('self', {}, await callerOf('self'));
    for (let depth = 1; depth <= 3; depth += 1) {
      await router().pass();
      const [child] = await childOf(top);
      if (child === undefined) throw new Error(`no child at depth ${String(depth)}`);
      expect(child.call_depth).toBe(depth);
      await w().callWorkflow(await w().claim(child.id), await callerOf('self'), {});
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
    // A parent deleted outright (a purge) leaves its child to the same cancel.
    const purged = await parked();
    await router().pass();
    const [c3] = await childOf(purged);
    if (c3 === undefined) throw new Error('no child');
    await h.db.deleteFrom('runs').where('id', '=', purged).execute();
    await router().pass();
    const c3Run = await h.db
      .selectFrom('runs')
      .select('status')
      .where('id', '=', c3.id)
      .executeTakeFirstOrThrow();
    expect(c3Run.status).toBe('cancelled');
    // A cancelled child owes nobody a result: the parents' waits stay as they ended.
    expect((await waitpointOf(cancelled)).status).toBe('closed');
    expect((await waitpointOf(timedOut)).status).toBe('timed_out');
  });
});
