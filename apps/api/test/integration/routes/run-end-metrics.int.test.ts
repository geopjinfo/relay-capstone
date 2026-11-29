import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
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
const w = () => worker(h.db);

async function sample(series: string): Promise<number> {
  const text = await h.metrics.registry.metrics();
  const line = text.split('\n').find((l) => l.startsWith(`${series} `));
  return Number(line?.split(' ')[1]);
}
// Cancel and reject are counted apart since D-275; their sum is what this file always checked.
async function cancelledCount(): Promise<number> {
  return (
    (await sample('relay_runs_cancelled_by_api_total{via="cancel"}')) +
    (await sample('relay_runs_cancelled_by_api_total{via="reject"}'))
  );
}

async function queuedRun(): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/workflows/wf_slow_fulfillment/trigger',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: { order_id: 'ord_1' } }),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}
const post = (url: string) => h.app.inject({ method: 'POST', url, headers: AUTH });

describe('run-end metrics on the api', () => {
  it('REQ-061: a cancel that ends the run counts once; one a worker must finish counts nothing', async () => {
    const start = await cancelledCount();
    const viaCancel = await sample('relay_runs_cancelled_by_api_total{via="cancel"}');
    expect((await post(`/runs/${await queuedRun()}/cancel`)).statusCode).toBe(200);
    expect(await cancelledCount()).toBe(start + 1);
    expect(await sample('relay_runs_cancelled_by_api_total{via="cancel"}')).toBe(viaCancel + 1);

    const leased = await queuedRun();
    await w().claim(leased);
    expect((await post(`/runs/${leased}/cancel`)).statusCode).toBe(202);
    expect(await cancelledCount()).toBe(start + 1);
  });

  it('REQ-061: reject counts the run cancelled; approve counts nothing', async () => {
    const start = await cancelledCount();
    const viaReject = await sample('relay_runs_cancelled_by_api_total{via="reject"}');
    const rejected = await queuedRun();
    await w().pause(await w().claim(rejected), 'apr_metrics_reject');
    expect((await post('/approvals/apr_metrics_reject/reject')).statusCode).toBe(200);
    expect(await cancelledCount()).toBe(start + 1);
    expect(await sample('relay_runs_cancelled_by_api_total{via="reject"}')).toBe(viaReject + 1);

    const approved = await queuedRun();
    await w().pause(await w().claim(approved), 'apr_metrics_approve');
    expect((await post('/approvals/apr_metrics_approve/approve')).statusCode).toBe(200);
    expect(await cancelledCount()).toBe(start + 1);
  });

  it('REQ-209: relay_approvals_pending follows pending approvals as they are decided', async () => {
    const before = await sample('relay_approvals_pending');
    const viaReject = await sample('relay_runs_cancelled_by_api_total{via="reject"}');
    const run = await queuedRun();
    await w().pause(await w().claim(run), 'apr_metrics_pending');
    expect(await sample('relay_approvals_pending')).toBe(before + 1);
    expect((await post('/approvals/apr_metrics_pending/reject')).statusCode).toBe(200);
    expect(await sample('relay_approvals_pending')).toBe(before);
    expect(await sample('relay_runs_cancelled_by_api_total{via="reject"}')).toBe(viaReject + 1);
  });
});
