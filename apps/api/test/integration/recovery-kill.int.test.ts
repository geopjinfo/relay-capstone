import { RecoveryChild } from '@relay/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTH, TOKEN, type ApiHarness } from '../support/api-harness.js';
import { failedRecoverySource, startRecoveryApi } from '../support/recovery-fixture.js';
import { isMsg, spawnWorker } from '../../../../test/harness/worker-process.js';

const environment = {
  NODE_ENV: 'test',
  RELAY_PROFILE: 'production',
  RELAY_RECOVERY: 'true',
  RELAY_RATE_LIMITS: 'false',
};
let api: ApiHarness;

beforeAll(async () => {
  api = await startRecoveryApi({ env: environment });
});
afterAll(async () => {
  await api.close();
});

describe('recovery transaction crash drill', { timeout: 30_000 }, () => {
  it.each(['before_child', 'child', 'link', 'prefix', 'job', 'audit', 'commit'])(
    'REQ-581: SIGKILL at the %s checkpoint leaves either all recovery rows or none',
    async (phase) => {
      const { source } = await failedRecoverySource(api.tdb.pool, { gate: true });
      const child = spawnWorker('../../apps/api/test/support/hold-recovery-api.ts', {
        ...environment,
        DATABASE_URL: api.tdb.url,
        RELAY_DEMO_TOKEN: TOKEN,
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RECOVERY_TEST_SOURCE: source,
        RECOVERY_TEST_PHASE: phase,
      });
      try {
        await child.waitFor(
          (line) =>
            typeof line['msg'] === 'string' && line['msg'].startsWith('Server listening at '),
        );
        await child.waitFor(isMsg('recovery checkpoint held', { phase }));
      } finally {
        await child.kill();
      }
      expect((await child.ended()).signal).toBe('SIGKILL');

      const rows = async () =>
        (
          await api.tdb.pool.query<{
            id: string;
            continuation: boolean;
            has_job: boolean;
            linked: boolean;
            steps: number;
            audits: number;
          }>(
            `SELECT r.id, r.recovery_continuation IS NOT NULL AS continuation,
           EXISTS (SELECT FROM jobs WHERE run_id = r.id) AS has_job,
           EXISTS (SELECT FROM run_recoveries WHERE child_run_id = r.id) AS linked,
           (SELECT count(*)::int FROM steps WHERE run_id = r.id) AS steps,
           (SELECT count(*)::int FROM audit_events WHERE target_id = r.id AND action = 'recovered') AS audits
         FROM runs r WHERE r.recovery_of = $1`,
            [source],
          )
        ).rows;

      const before = await rows();
      expect(before).toHaveLength(phase === 'commit' ? 1 : 0);
      const replay = await api.app.inject({
        method: 'POST',
        url: `/runs/${source}/recover`,
        headers: AUTH,
        payload: { confirm: true },
      });
      expect(replay.statusCode, replay.body).toBe(phase === 'commit' ? 200 : 202);
      const recovered = RecoveryChild.parse(replay.json());
      if (phase === 'commit') expect(recovered.run_id).toBe(before[0]?.id);
      expect(await rows()).toEqual([
        {
          id: recovered.run_id,
          continuation: true,
          has_job: true,
          linked: true,
          steps: 3,
          audits: 1,
        },
      ]);
    },
  );
});
