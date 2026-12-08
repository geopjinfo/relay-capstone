import { RecoveryChild } from '@relay/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ApiHarness } from '../../support/api-harness.js';
import { AUTH } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-264, REQ-266: a recovery child runs under its source run's concurrency key and throttle, read
// from the same input. With RELAY_INTAKE_HOLD on too (REQ-385), the child goes in through the
// intake insert and keeps both.
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_RECOVERY: 'true',
  RELAY_CONCURRENCY_KEYS: 'true',
  RELAY_THROTTLE_KEYS: 'true',
};
let api: ApiHarness;
let held: ApiHarness;
beforeAll(async () => {
  [api, held] = await Promise.all([
    startRecoveryApi({ env: ENV }),
    startRecoveryApi({ env: { ...ENV, RELAY_INTAKE_HOLD: 'true' } }),
  ]);
  for (const h of [api, held]) {
    await h.tdb.pool.query(
      "UPDATE worker_presence SET features = features || ARRAY['concurrency_keys', 'throttle_keys']",
    );
  }
});
afterAll(async () => {
  await Promise.all([api.close(), held.close()]);
});

const HARNESSES: [string, () => ApiHarness][] = [
  ['without', () => api],
  ['with', () => held],
];

async function recover(h: ApiHarness, source: string): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: `/runs/${source}/recover`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({ confirm: true }),
  });
  expect(res.statusCode, res.body).toBe(202);
  return RecoveryChild.parse(res.json()).run_id;
}

it.each(HARNESSES)(
  'REQ-264: a recovery child carries the key and limit of its source run and needs the keyed claim, %s the intake hold flag',
  async (_label, harness) => {
    const h = harness();
    const { source } = await failedRecoverySource(h.tdb.pool);
    await h.tdb.pool.query(
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{trigger,concurrency}',
       '{"key": "order-{{trigger.body.order}}", "limit": 2}') WHERE id = $1`,
      [source],
    );
    const child = await recover(h, source);
    const { rows } = await h.tdb.pool.query<{
      concurrency_key: string;
      concurrency_limit: number;
      required_features: string[];
    }>(
      `SELECT j.concurrency_key, j.concurrency_limit, r.required_features
       FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = $1`,
      [child],
    );
    expect(rows[0]).toMatchObject({ concurrency_key: 'order-7', concurrency_limit: 2 });
    expect(rows[0]?.required_features).toContain('concurrency_keys');
  },
);

it.each(HARNESSES)(
  'REQ-266: a recovery child is throttled by its source definition even though the source job was admitted, %s the intake hold flag',
  async (_label, harness) => {
    const h = harness();
    const { source } = await failedRecoverySource(h.tdb.pool);
    await h.tdb.pool.query(
      `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{trigger,throttle}',
       '{"key": "order-{{trigger.body.order}}", "limit": 5, "period_seconds": 60}') WHERE id = $1`,
      [source],
    );
    // The claim cleared the source job's throttle when it admitted it.
    const sourceJob = await h.tdb.pool.query<{ throttle_key: string | null }>(
      'SELECT throttle_key FROM jobs WHERE run_id = $1',
      [source],
    );
    expect(sourceJob.rows[0]?.throttle_key ?? null).toBeNull();
    const child = await recover(h, source);
    const { rows } = await h.tdb.pool.query<{
      throttle_key: string;
      throttle_limit: number;
      throttle_period_ms: number;
      required_features: string[];
    }>(
      `SELECT j.throttle_key, j.throttle_limit, j.throttle_period_ms, r.required_features
       FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = $1`,
      [child],
    );
    expect(rows[0]).toMatchObject({
      throttle_key: 'order-7',
      throttle_limit: 5,
      throttle_period_ms: 60_000,
    });
    expect(rows[0]?.required_features).toContain('throttle_keys');
  },
);
