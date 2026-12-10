import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BulkActionCreated, ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';

let h: ApiHarness;
let prod: ApiHarness;

beforeAll(async () => {
  // A lock wait longer than the cap, so the cap is what ends the request.
  const env = { DATABASE_HOLD_CAP_MS: '300', DATABASE_LOCK_TIMEOUT_MS: '8000' };
  // Production builds the bulk processor, the background job this file holds past the cap.
  [h, prod] = await Promise.all([
    startApi({ env }),
    startApi({ env: { ...env, RELAY_PROFILE: 'production' } }),
  ]);
  await Promise.all([h.seed(), prod.seed()]);
});
afterAll(async () => {
  await Promise.all([h.close(), prod.close()]);
});

const JSON_TYPE = { 'content-type': 'application/json' };

async function queuedRun(on: ApiHarness = h): Promise<string> {
  const res = await on.app.inject({
    method: 'POST',
    url: '/workflows/wf_slow_fulfillment/trigger',
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: { order_id: 'ord_cap' } }),
  });
  return TriggerResponse.parse(JSON.parse(res.body)).run_id;
}

const cancel = (runId: string) =>
  h.app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, headers: AUTH });

describe('request hold cap', () => {
  it('REQ-746: a request transaction held past DATABASE_HOLD_CAP_MS answers 503 database_busy and changes nothing', async () => {
    const runId = await queuedRun();
    const holder = await h.tdb.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [runId]);
      await holder.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [runId]);
      const started = Date.now();
      const res = await cancel(runId);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_busy');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const run = await h.db
      .selectFrom('runs')
      .select(['status', 'cancel_requested_at'])
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(run).toEqual({ status: 'queued', cancel_requested_at: null });
    // Once the lock is gone the same request goes through on the same pool.
    expect((await cancel(runId)).statusCode).toBe(200);
  });
});

describe('background work and the hold cap', () => {
  it('REQ-746: the bulk processor runs without the cap, so its transaction outlasts DATABASE_HOLD_CAP_MS and commits', async () => {
    const runId = await queuedRun(prod);
    const created = await prod.app.inject({
      method: 'POST',
      url: '/bulk-actions/cancel',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({ confirm: true, filter: { workflowId: 'wf_slow_fulfillment' } }),
    });
    expect(created.statusCode, created.body).toBe(202);
    const actionId = BulkActionCreated.parse(JSON.parse(created.body)).bulk_action_id;
    const processor = prod.bulkProcessor;
    if (processor === undefined) throw new Error('no bulk processor under production');
    // Hold the run's rows for well past the 300 ms cap, then let go: a capped transaction would
    // be cancelled while it waits, an uncapped one gets the lock and commits.
    const holder = await prod.tdb.pool.connect();
    let tick: Promise<number> | undefined;
    const started = Date.now();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [runId]);
      await holder.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [runId]);
      tick = processor.tick();
      await new Promise((r) => setTimeout(r, 900));
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await tick).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    const run = await prod.db
      .selectFrom('runs')
      .select('status')
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(run.status).toBe('cancelled');
    const item = await prod.db
      .selectFrom('bulk_action_runs')
      .select('outcome')
      .where('bulk_action_id', '=', actionId)
      .where('run_id', '=', runId)
      .executeTakeFirstOrThrow();
    expect(item.outcome).toBe('done');
  });
});
