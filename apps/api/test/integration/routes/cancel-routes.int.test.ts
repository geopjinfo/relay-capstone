import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalList, CancelResponse, ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { worker } from '../../support/pause.js';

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
const w = () => worker(h.db);

async function queuedRun(): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows/wf_slow_fulfillment/trigger',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}
const cancel = (runId: string, payload?: string) =>
  h.app.inject({
    method: 'POST',
    url: `/runs/${runId}/cancel`,
    headers: { ...AUTH, ...JSON_TYPE },
    ...(payload === undefined ? {} : { payload }),
  });
const rows = async (runId: string) => {
  const run = await h.db
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.run_id', 'runs.id')
    .select([
      'runs.status',
      'runs.error',
      'runs.cancel_requested_at',
      'runs.finished_at',
      'jobs.state',
      'jobs.run_at',
    ])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow();
  const steps = await h.db
    .selectFrom('steps')
    .select(['status', 'error'])
    .where('run_id', '=', runId)
    .orderBy('step_seq')
    .execute();
  return { run, steps };
};

/** 200 with the run already cancelled, the job done and every open wait cancelled. */
async function expectEnded(runId: string): Promise<void> {
  const res = await cancel(runId);
  expect(res.statusCode).toBe(200);
  const body = CancelResponse.parse(JSON.parse(res.body));
  expect(body).toMatchObject({ run_id: runId, status: 'cancelled' });
  expect(body.cancel_requested_at).not.toBeNull();
  const { run, steps } = await rows(runId);
  expect(run).toMatchObject({ status: 'cancelled', state: 'done' });
  expect(run.error).toMatchObject({ code: 'cancelled' });
  expect(run.finished_at).not.toBeNull();
  for (const s of steps)
    expect(s).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
}

describe('cancel', () => {
  it('REQ-043: a queued run ends cancelled at once with no step', async () => {
    const runId = await queuedRun();
    await expectEnded(runId);
    expect((await rows(runId)).steps).toEqual([]);
  });

  it('REQ-043: a run in a delay ends cancelled and its waiting step is cancelled', async () => {
    const runId = await queuedRun();
    await w().delay(await w().claim(runId), 20_000);
    await expectEnded(runId);
  });

  it('REQ-284: a run waiting for an event ends cancelled and its waitpoint is closed', async () => {
    const runId = await queuedRun();
    await w().waitEvent(await w().claim(runId), 20_000);
    await expectEnded(runId);
    const wp = await h.db
      .selectFrom('waitpoints')
      .select(['status', 'payload'])
      .where('run_id', '=', runId)
      .execute();
    expect(wp).toEqual([{ status: 'closed', payload: null }]);
  });

  it('REQ-043: a run waiting to retry ends cancelled and the retry_wait step is cancelled', async () => {
    const runId = await queuedRun();
    await w().retryWait(await w().claim(runId), 20_000);
    await expectEnded(runId);
  });

  it('REQ-043: a waiting_approval run ends cancelled, its approval closed, and deciding it is 409', async () => {
    const runId = await queuedRun();
    await w().pause(await w().claim(runId), 'apr_cancel_1');
    await expectEnded(runId);
    const approval = await h.db
      .selectFrom('approvals')
      .select('status')
      .where('id', '=', 'apr_cancel_1')
      .executeTakeFirstOrThrow();
    expect(approval.status).toBe('closed');
    const pending = await h.app.inject({
      method: 'GET',
      url: '/approvals?status=pending',
      headers: AUTH,
    });
    expect(ApprovalList.parse(JSON.parse(pending.body)).some((a) => a.id === 'apr_cancel_1')).toBe(
      false,
    );
    for (const verb of ['approve', 'reject']) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/approvals/apr_cancel_1/${verb}`,
        headers: { ...AUTH, ...JSON_TYPE },
      });
      expect(res.statusCode).toBe(409);
    }
  });

  it('REQ-043: a leased run gets 202 and the flag; the job and run stay as the worker left them', async () => {
    const runId = await queuedRun();
    await w().claim(runId);
    const res = await cancel(runId);
    expect(res.statusCode).toBe(202);
    const body = CancelResponse.parse(JSON.parse(res.body));
    expect(body.status).toBe('running');
    expect(body.cancel_requested_at).not.toBeNull();
    const { run } = await rows(runId);
    expect(run).toMatchObject({ status: 'running', state: 'leased' });
    // A second request keeps the first time.
    const again = CancelResponse.parse(JSON.parse((await cancel(runId)).body));
    expect(again.cancel_requested_at).toBe(body.cancel_requested_at);
  });

  it('REQ-043: a leased run whose lease has expired is still the 202 flag path', async () => {
    const runId = await queuedRun();
    await w().claim(runId);
    await h.db
      .updateTable('jobs')
      .set({ lease_expires_at: sql<Date>`now() - interval '1 minute'` })
      .where('run_id', '=', runId)
      .execute();
    const res = await cancel(runId);
    expect(res.statusCode).toBe(202);
    expect((await rows(runId)).run).toMatchObject({ status: 'running', state: 'leased' });
  });

  it('D-067: a cancel arriving mid-claim waits for the claim to commit, then takes the flag path', async () => {
    const runId = await queuedRun();
    let pending: ReturnType<typeof cancel> | undefined;
    await h.db.transaction().execute(async (trx) => {
      // A claim in progress: the job row is locked and about to become leased.
      await trx
        .selectFrom('jobs')
        .select('run_id')
        .where('run_id', '=', runId)
        .forUpdate()
        .execute();
      await trx
        .updateTable('jobs')
        .set({
          state: 'leased',
          lease_owner: 'w-race',
          lease_expires_at: sql<Date>`now() + interval '30 seconds'`,
        })
        .where('run_id', '=', runId)
        .execute();
      await trx.updateTable('runs').set({ status: 'running' }).where('id', '=', runId).execute();
      pending = cancel(runId);
      // Give the cancel time to reach the lock; it must wait, not skip or fail.
      await sleep(300);
    });
    const res = await pending;
    expect(res?.statusCode).toBe(202);
    expect((await rows(runId)).run).toMatchObject({ status: 'running', state: 'leased' });
  });

  it('REQ-020: a released run with an open dispatching row takes the flag path and is due now', async () => {
    const runId = await queuedRun();
    await w().releasedDispatching(await w().claim(runId), 60_000);
    const res = await cancel(runId);
    expect(res.statusCode).toBe(202);
    const body = CancelResponse.parse(JSON.parse(res.body));
    expect(body).toMatchObject({ run_id: runId, status: 'running' });
    expect(body.cancel_requested_at).not.toBeNull();
    const again = await cancel(runId);
    expect(again.statusCode).toBe(202);
    expect(CancelResponse.parse(JSON.parse(again.body)).cancel_requested_at).toBe(
      body.cancel_requested_at,
    );
    const { run, steps } = await rows(runId);
    expect(run).toMatchObject({ status: 'running', state: 'ready' });
    expect(run.cancel_requested_at).not.toBeNull();
    // Due now, not in a minute: the next claim re-sends with the stored key, then cancels.
    expect(run.run_at.getTime()).toBeLessThan(Date.now() + 5_000);
    // The row never goes cancelled without that re-send.
    expect(steps).toEqual([{ status: 'dispatching', error: null }]);
  });

  it('REQ-020: a terminal run is 409 run_already_terminal', async () => {
    const runId = await queuedRun();
    await expectEnded(runId);
    const res = await cancel(runId);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('run_already_terminal');
  });

  it('REQ-024, REQ-025, REQ-071: unknown is 404, the token is needed, a body is refused', async () => {
    const missing = await cancel('run_nope');
    expect(missing.statusCode).toBe(404);
    expect(errorOf(missing.body).code).toBe('not_found');
    const runId = await queuedRun();
    const noToken = await h.app.inject({
      method: 'POST',
      url: `/runs/${runId}/cancel`,
      headers: JSON_TYPE,
    });
    expect(noToken.statusCode).toBe(401);
    const withBody = await cancel(runId, '{"force":true}');
    expect(withBody.statusCode).toBe(400);
    expect((await rows(runId)).run.status).toBe('queued');
    // An empty JSON body is fine (the smoke test sends one).
    expect((await cancel(runId, '')).statusCode).toBe(200);
  });

  it('REQ-043: a cancel and an approve racing on one paused run settle on one outcome', async () => {
    const runId = await queuedRun();
    await w().pause(await w().claim(runId), 'apr_race_1');
    const [c, a] = await Promise.all([
      cancel(runId),
      h.app.inject({
        method: 'POST',
        url: '/approvals/apr_race_1/approve',
        headers: { ...AUTH, ...JSON_TYPE },
      }),
    ]);
    const { run } = await rows(runId);
    if (a.statusCode === 200) {
      // Approve won: the job was ready and unleased, so cancel ended the run anyway.
      expect(c.statusCode).toBe(200);
    } else {
      expect(a.statusCode).toBe(409);
      expect(c.statusCode).toBe(200);
    }
    expect(run).toMatchObject({ status: 'cancelled', state: 'done' });
  });
});
