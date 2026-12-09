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
  it('REQ-740: drains a small flood at 1 and 3 real workers and reports B waits per phase', async () => {
    const options = drillOptions({ runs: '40', workers: '1,3', 'b-interval-ms': '100' });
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
  }, 120_000);
});
