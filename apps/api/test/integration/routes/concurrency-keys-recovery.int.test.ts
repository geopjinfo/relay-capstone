import { RecoveryChild } from '@relay/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ApiHarness } from '../../support/api-harness.js';
import { AUTH } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-264, REQ-266: a recovery child runs under its source run's concurrency key and throttle, read
// from the same input.
let api: ApiHarness;
beforeAll(async () => {
  api = await startRecoveryApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_RECOVERY: 'true',
      RELAY_CONCURRENCY_KEYS: 'true',
      RELAY_THROTTLE_KEYS: 'true',
    },
  });
  await api.tdb.pool.query(
    "UPDATE worker_presence SET features = features || ARRAY['concurrency_keys', 'throttle_keys']",
  );
});
afterAll(async () => {
  await api.close();
});

it('REQ-264: a recovery child carries the key and limit of its source run and needs the keyed claim', async () => {
  const { source } = await failedRecoverySource(api.tdb.pool);
  await api.tdb.pool.query(
    `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{trigger,concurrency}',
       '{"key": "order-{{trigger.body.order}}", "limit": 2}') WHERE id = $1`,
    [source],
  );
  const res = await api.app.inject({
    method: 'POST',
    url: `/runs/${source}/recover`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({ confirm: true }),
  });
  expect(res.statusCode, res.body).toBe(202);
  const child = RecoveryChild.parse(res.json()).run_id;
  const { rows } = await api.tdb.pool.query<{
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
});

it('REQ-266: a recovery child is throttled by its source definition even though the source job was admitted', async () => {
  const { source } = await failedRecoverySource(api.tdb.pool);
  await api.tdb.pool.query(
    `UPDATE runs SET definition_snapshot = jsonb_set(definition_snapshot, '{trigger,throttle}',
       '{"key": "order-{{trigger.body.order}}", "limit": 5, "period_seconds": 60}') WHERE id = $1`,
    [source],
  );
  // The claim cleared the source job's throttle when it admitted it.
  const sourceJob = await api.tdb.pool.query<{ throttle_key: string | null }>(
    'SELECT throttle_key FROM jobs WHERE run_id = $1',
    [source],
  );
  expect(sourceJob.rows[0]?.throttle_key ?? null).toBeNull();
  const res = await api.app.inject({
    method: 'POST',
    url: `/runs/${source}/recover`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({ confirm: true }),
  });
  expect(res.statusCode, res.body).toBe(202);
  const child = RecoveryChild.parse(res.json()).run_id;
  const { rows } = await api.tdb.pool.query<{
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
});
