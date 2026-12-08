import { RecoveryChild } from '@relay/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ApiHarness } from '../../support/api-harness.js';
import { AUTH } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-264: a recovery child runs under its source run's concurrency key, read from the same input.
// With RELAY_INTAKE_HOLD on too (REQ-385), the child goes in through the intake insert and keeps it.
const ENV = { RELAY_PROFILE: 'production', RELAY_RECOVERY: 'true', RELAY_CONCURRENCY_KEYS: 'true' };
let api: ApiHarness;
let held: ApiHarness;
beforeAll(async () => {
  [api, held] = await Promise.all([
    startRecoveryApi({ env: ENV }),
    startRecoveryApi({ env: { ...ENV, RELAY_INTAKE_HOLD: 'true' } }),
  ]);
  for (const h of [api, held]) {
    await h.tdb.pool.query(
      "UPDATE worker_presence SET features = array_append(features, 'concurrency_keys')",
    );
  }
});
afterAll(async () => {
  await Promise.all([api.close(), held.close()]);
});

it.each([
  ['without', () => api],
  ['with', () => held],
])(
  'REQ-264: a recovery child carries the key and limit of its source run and needs the keyed claim, %s the intake hold flag',
  async (_label, harness) => {
    const api = harness();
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
  },
);
