import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../../support/recovery-fixture.js';

// REQ-773 (D-2076): through the real wiring on a relay_api login, so the billing read runs under
// the org policy as in production.
const JSON_TYPE = { 'content-type': 'application/json' };
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_RECOVERY: 'true',
  RELAY_BILLING: 'true',
  STRIPE_WEBHOOK_SECRET: 'whsec_dunning_test_secret',
};
let owner: ApiHarness;
let h: ApiHarness;
beforeAll(async () => {
  owner = await startRecoveryApi({ env: ENV });
  const login = `relay_dunning_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
  });
});
afterAll(async () => {
  await h.close();
  await owner.close();
});

const overdueFor = (days: number) =>
  owner.tdb.pool.query(
    `INSERT INTO org_billing (org_id, status, past_due_since)
     VALUES ('org_default', 'past_due', now() - make_interval(days => $1))
     ON CONFLICT (org_id) DO UPDATE SET status = 'past_due', past_due_since = EXCLUDED.past_due_since`,
    [days],
  );
const paid = () =>
  owner.tdb.pool.query(
    `UPDATE org_billing SET status = 'active', past_due_since = NULL WHERE org_id = 'org_default'`,
  );
const trigger = (workflow: string) =>
  h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ input: {} }),
  });
const recover = (source: string) =>
  h.app.inject({
    method: 'POST',
    url: `/runs/${source}/recover`,
    headers: { ...AUTH, ...JSON_TYPE },
    payload: JSON.stringify({ confirm: true }),
  });

describe('billing dunning (REQ-773)', () => {
  it('REQ-773: a week into a failed payment a trigger and a recovery are 403; within it and once paid they start', async () => {
    const { source, workflow } = await failedRecoverySource(owner.tdb.pool);
    const runs = async () =>
      Number(
        (
          await owner.tdb.pool.query<{ n: string }>(
            `SELECT count(*) AS n FROM runs WHERE workflow_id = $1`,
            [workflow],
          )
        ).rows[0]?.n,
      );
    const before = await runs();

    await overdueFor(8);
    const refused = await trigger(workflow);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.body).toContain('overdue');
    const recovery = await recover(source);
    expect(recovery.statusCode, recovery.body).toBe(403);
    expect(await runs()).toBe(before);

    await overdueFor(6);
    expect((await trigger(workflow)).statusCode).toBe(202);

    await overdueFor(8);
    await paid();
    expect((await recover(source)).statusCode).toBe(202);
    expect(await runs()).toBe(before + 2);
  });
});
