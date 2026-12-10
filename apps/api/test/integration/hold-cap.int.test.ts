import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';

let h: ApiHarness;

beforeAll(async () => {
  // A lock wait longer than the cap, so the cap is what ends the request.
  h = await startApi({ env: { DATABASE_HOLD_CAP_MS: '300', DATABASE_LOCK_TIMEOUT_MS: '8000' } });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

const JSON_TYPE = { 'content-type': 'application/json' };

async function queuedRun(): Promise<string> {
  const res = await h.app.inject({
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
