import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import {
  createDb,
  createHealthRepository,
  createUnitOfWork,
  MIGRATIONS_DIR,
  type HealthRepository,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let health: HealthRepository;
let wf: string;

beforeAll(async () => {
  db = await createTestDatabase();
  health = createHealthRepository(createDb(db.pool));
  wf = await insertWorkflow(db.pool);
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  await db.pool.query('UPDATE runs SET reclaim_count = 0');
  await db.pool.query('DELETE FROM worker_presence');
});
afterAll(async () => {
  await db.drop();
});

/** A job leased by `owner`, its lease ending `expiresInSeconds` from now (negative: expired). */
async function leased(owner: string, expiresInSeconds: number): Promise<string> {
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query(
    `UPDATE jobs SET state = 'leased', lease_owner = $2,
            lease_expires_at = now() + $3 * interval '1 second'
      WHERE run_id = $1`,
    [runId, owner, expiresInSeconds],
  );
  return runId;
}

async function asApi<T>(workspaceId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_api');
    await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [workspaceId]);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('System health snapshot (REQ-375)', () => {
  it('REQ-375: counts leases, expired leases with the oldest age, reclaimed live runs and due work', async () => {
    await leased('w-live', 30);
    const stale = await leased('w-gone', -120);
    await leased('w-gone', -5);
    await db.pool.query('UPDATE runs SET reclaim_count = 1 WHERE id = $1', [stale]);
    await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
    await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: 3_600_000 });

    const s = await health.snapshot(60);
    expect(s).toMatchObject({ leased: 3, expired: 2, reclaimed: 1, due: 1 });
    expect(s.oldestExpiredSeconds).toBeGreaterThanOrEqual(119);
    expect(s.oldestExpiredSeconds).toBeLessThan(180);
  });

  it('REQ-375: a job parked after a claim is not counted as reclaimed', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(`UPDATE jobs SET claims = 3 WHERE run_id = $1`, [runId]);
    expect((await health.snapshot(60)).reclaimed).toBe(0);
  });

  it('REQ-375: lists announced workers and lease holders with no fresh presence row', async () => {
    await db.pool.query(
      `INSERT INTO worker_presence (owner, worker_version, features) VALUES
         ('w-a', 'relay-worker/2', '{secret_refs,code_step}'),
         ('w-stale', 'relay-worker/1', '{}')`,
    );
    await db.pool.query(
      `UPDATE worker_presence SET seen_at = now() - interval '5 minutes' WHERE owner = 'w-stale'`,
    );
    await leased('w-a', 30);
    await leased('w-old', 30);
    await leased('w-expired', -30);

    expect((await health.snapshot(60)).workers).toEqual([
      { owner: 'w-a', version: 'relay-worker/2', features: ['secret_refs', 'code_step'] },
      { owner: 'w-old', version: null, features: null },
    ]);
  });

  it('REQ-375: reports the applied migrations by name, the same names as the bundled files', async () => {
    const bundled = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.slice(0, -4))
      .sort();
    expect((await health.snapshot(60)).migrations).toEqual(bundled);
  });

  it('REQ-375: the api role sees every workspace through the function, and nothing more', async () => {
    await leased('w-x', 30);
    await asApi('ws_other', async (c) => {
      const res = await c.query<{ leased: string }>('SELECT leased FROM relay_health_snapshot(60)');
      expect(res.rows[0]?.leased).toBe('1');
    });
    for (const sql of ['SELECT 1 FROM worker_presence', 'SELECT 1 FROM pgmigrations']) {
      await expect(asApi('ws_default', (c) => c.query(sql))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('REQ-375: only the api role may run the snapshot', async () => {
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'relay_health_snapshot(double precision)', 'EXECUTE') AS ok
         FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge']) r ORDER BY 1`,
    );
    expect(res.rows).toEqual([
      { role: 'relay_api', ok: true },
      { role: 'relay_purge', ok: false },
      { role: 'relay_worker', ok: false },
    ]);
  });

  it('REQ-375: the retention backlog counts finished runs past the days, capped, in its workspace only', async () => {
    const old: string[] = [];
    for (let i = 0; i < 3; i++) old.push(await insertQueuedRun(db.pool, { workflowId: wf }));
    const recent = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `UPDATE runs SET status = 'succeeded', finished_at = now() - interval '40 days'
        WHERE id = ANY($1)`,
      [old],
    );
    await db.pool.query(
      `UPDATE runs SET status = 'succeeded', finished_at = now() - interval '1 day' WHERE id = $1`,
      [recent],
    );
    const before = await health.retentionBacklog(30, 10_000);
    expect(before).toBeGreaterThanOrEqual(3);
    expect(await health.retentionBacklog(30, 2)).toBe(2);
    // As the api runs it: its own role, its workspace set for row security.
    const apiPool = new pg.Pool({ connectionString: db.url, max: 1, options: '-c role=relay_api' });
    apiPool.on('error', () => undefined);
    try {
      const backlogIn = async (workspaceId: string) =>
        (
          await createUnitOfWork(createDb(apiPool), createHealthRepository, {
            workspaceId,
          }).transaction(async (h) => ({ ok: true, n: await h.retentionBacklog(30, 10_000) }))
        ).n;
      expect(await backlogIn('ws_default')).toBe(before);
      expect(await backlogIn('ws_other')).toBe(0);
    } finally {
      await apiPool.end();
    }
  });
});
