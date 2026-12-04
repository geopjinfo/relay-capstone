import { describe, expect, it } from 'vitest';
import { useDbRoleStack } from './support/db-role-stack.js';

const { api, database, logins, parkedRun, waitForRun } = useDbRoleStack();

describe('api and worker as separate database roles', { timeout: 90_000 }, () => {
  it('REQ-218, REQ-219: an approved refund runs to the end with the api and worker each on its own role', async () => {
    const { runId, approvalId } = await parkedRun('ord_2002');
    expect((await api('POST', `/approvals/${approvalId}/approve`)).status).toBe(200);
    const done = await waitForRun(runId, 'succeeded');
    expect(done.steps.find((s) => s.node_id === 'issue_refund')?.status).toBe('succeeded');
    // The stack really is connected as the two logins, not as the owner.
    const users = await database().pool.query<{ usename: string }>(
      `SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database() ORDER BY 1`,
    );
    expect(users.rows.map((r) => r.usename)).toEqual(
      expect.arrayContaining([logins.relay_api, logins.relay_worker]),
    );
  });

  it('REQ-218, REQ-219: reject and cancel, the api-side ends of a run, work on the api role', async () => {
    const rejected = await parkedRun('ord_2003');
    const res = await api('POST', `/approvals/${rejected.approvalId}/reject`);
    expect(res.status).toBe(200);
    expect((await waitForRun(rejected.runId, 'cancelled')).status).toBe('cancelled');

    const parked = await parkedRun('ord_2004');
    expect((await api('POST', `/runs/${parked.runId}/cancel`)).status).toBe(200);
    expect((await waitForRun(parked.runId, 'cancelled')).status).toBe('cancelled');
  });
});
