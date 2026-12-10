import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drillOptions } from '../../scripts/noisy-neighbour-plan.mjs';
import { runDrill } from '../../scripts/noisy-neighbour-drill.mjs';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

describe('noisy-neighbour drill', () => {
  it('REQ-740: drains a small flood at 1 and 3 real workers, each tenant in its own workspace', async () => {
    // 45 s per phase keeps both phases inside the test's own 120 s, so a stall fails here
    // with the drill's message and its finally stops the workers before the database is dropped.
    const options = drillOptions({
      runs: '40',
      workers: '1,3',
      'b-interval-ms': '100',
      'timeout-ms': '45000',
    });
    const reports = await runDrill(options, db.url, { log: () => undefined });

    expect(reports.map((r) => r.workers)).toEqual([1, 3]);
    for (const { b, a, runs } of reports) {
      expect(runs).toBe(40);
      expect(b.count).toBeGreaterThan(0);
      expect(b.p50Ms).toBeGreaterThanOrEqual(0);
      expect(b.p95Ms).toBeGreaterThanOrEqual(b.p50Ms);
      expect(a.drainMs).toBeGreaterThan(0);
    }
    // Every run of both tenants ended succeeded, or runDrill would have thrown.
    const { rows } = await db.pool.query<{ status: string }>(
      `SELECT DISTINCT status FROM runs WHERE workflow_id LIKE 'wf_nn_%'`,
    );
    expect(rows.map((r) => r.status)).toEqual(['succeeded']);
    // Four tenants (A and B per phase), each in its own org and workspace, and every step the
    // worker wrote landed in its run's workspace (REQ-714).
    const { rows: places } = await db.pool.query<{ wf: string; ws: string; org: string }>(
      `SELECT DISTINCT r.workflow_id AS wf, r.workspace_id AS ws, w.org_id AS org
         FROM runs r JOIN workspaces w ON w.id = r.workspace_id
        WHERE r.workflow_id LIKE 'wf_nn_%'`,
    );
    expect(places).toHaveLength(4);
    expect(new Set(places.map((p) => p.ws)).size).toBe(4);
    expect(new Set(places.map((p) => p.org)).size).toBe(4);
    expect(places.every((p) => p.ws.startsWith('ws_nn_') && p.org.startsWith('org_nn_'))).toBe(
      true,
    );
    const { rows: stray } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM steps s JOIN runs r ON r.id = s.run_id
        WHERE r.workflow_id LIKE 'wf_nn_%' AND s.workspace_id <> r.workspace_id`,
    );
    expect(stray[0]?.n).toBe(0);
  }, 120_000);

  it('REQ-740: still runs both tenants in ws_default with --workspaces default, as E-033 did', async () => {
    const options = drillOptions({
      runs: '20',
      workers: '1',
      workspaces: 'default',
      'b-interval-ms': '100',
      'timeout-ms': '45000',
    });
    const [report] = await runDrill(options, db.url, { log: () => undefined });
    expect(report?.runs).toBe(20);
    const { rows } = await db.pool.query<{ ws: string }>(
      `SELECT DISTINCT workspace_id AS ws FROM runs
        WHERE workflow_id LIKE 'wf\\_nn\\_%' AND workspace_id = 'ws_default'`,
    );
    expect(rows).toEqual([{ ws: 'ws_default' }]);
  }, 60_000);

  it('REQ-740: refuses to start while a job from an earlier drill is still due', async () => {
    // A run killed mid-phase leaves ready jobs behind; they would be claimed ahead of the flood.
    await db.pool.query(
      `UPDATE jobs SET state = 'ready', run_at = now()
        WHERE run_id = (SELECT id FROM runs WHERE workflow_id LIKE 'wf_nn_%' LIMIT 1)`,
    );
    const options = drillOptions({ runs: '1', workers: '1', 'timeout-ms': '5000' });
    await expect(runDrill(options, db.url, { log: () => undefined })).rejects.toThrow(
      /1 jobs are already due or leased \(1 from an earlier drill\)/,
    );
    await db.pool.query(`UPDATE jobs SET state = 'done' WHERE state = 'ready'`);
  }, 30_000);
});
