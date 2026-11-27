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

async function cancelledCount(): Promise<number> {
  const text = await h.metrics.registry.metrics();
  const line = text
    .split('\n')
    .find((l) => l.startsWith('relay_runs_ended_total{status="cancelled"} '));
  return Number(line?.split(' ')[1]);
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
    expect((await post(`/runs/${await queuedRun()}/cancel`)).statusCode).toBe(200);
    expect(await cancelledCount()).toBe(start + 1);

    const leased = await queuedRun();
    await w().claim(leased);
    expect((await post(`/runs/${leased}/cancel`)).statusCode).toBe(202);
    expect(await cancelledCount()).toBe(start + 1);
  });

  it('REQ-061: reject counts the run cancelled; approve counts nothing', async () => {
    const start = await cancelledCount();
    const rejected = await queuedRun();
    await w().pause(await w().claim(rejected), 'apr_metrics_reject');
    expect((await post('/approvals/apr_metrics_reject/reject')).statusCode).toBe(200);
    expect(await cancelledCount()).toBe(start + 1);

    const approved = await queuedRun();
    await w().pause(await w().claim(approved), 'apr_metrics_approve');
    expect((await post('/approvals/apr_metrics_approve/approve')).statusCode).toBe(200);
    expect(await cancelledCount()).toBe(start + 1);
  });
});
