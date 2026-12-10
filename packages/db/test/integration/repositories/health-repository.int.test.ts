import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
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

// REQ-780 (D-2269): a multi-mode claim leaves a suspended org's expired leases as they are, so the
// leases check leaves them out rather than warn for the whole suspension.
describe('System health snapshot with a suspended org (REQ-780)', () => {
  let otherWf: string;

  beforeAll(async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_hs_b', 'org_hs_b')`);
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_hs_b', 'org_hs_b', 'ws_hs_b')`,
    );
    otherWf = await insertWorkflow(db.pool, { workspaceId: 'ws_hs_b' });
  });
  afterEach(async () => {
    await db.pool.query('DELETE FROM org_suspensions');
  });

  /** A job of org_hs_b, leased by `owner` and expiring `expiresInSeconds` from now. */
  async function leasedInOther(owner: string, expiresInSeconds: number): Promise<void> {
    const runId = `run_${randomUUID()}`;
    await db.pool.query(
      `WITH r AS (
         INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input,
                           trace_id, workspace_id)
         SELECT $1, w.id, w.definition, 'running', 'manual', '{}', 'trace', 'ws_hs_b'
           FROM workflows w WHERE w.id = $2
         RETURNING id)
       INSERT INTO jobs (run_id, state, run_at, workspace_id, lease_owner, lease_expires_at)
       SELECT id, 'leased', now(), 'ws_hs_b', $3, now() + $4 * interval '1 second' FROM r`,
      [runId, otherWf, owner, expiresInSeconds],
    );
  }

  const suspendDefault = () =>
    db.pool.query(
      `INSERT INTO org_suspensions (org_id, reason, suspended_by)
       VALUES ('org_default', 'abuse', 'usr_op')`,
    );

  it("REQ-780: leaves a suspended org's expired leases out of the expired count and the oldest age", async () => {
    const stale = await leased('w-gone', -300);
    await leased('w-live', 30);
    await leasedInOther('w-gone', -90);
    // The suspended org's reclaimed run and due ready job still count as reclaimed and due.
    await db.pool.query('UPDATE runs SET reclaim_count = 1 WHERE id = $1', [stale]);
    await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
    const before = await health.snapshot(60);
    expect(before).toMatchObject({ reclaimed: 1, due: 1 });
    await suspendDefault();

    const s = await health.snapshot(60);
    // Every lease is still counted as leased; only the suspended org's expired one is left out.
    expect(s).toMatchObject({
      leased: 3,
      expired: 1,
      reclaimed: before.reclaimed,
      due: before.due,
    });
    expect(s.oldestExpiredSeconds).toBeGreaterThanOrEqual(89);
    expect(s.oldestExpiredSeconds).toBeLessThan(150);

    await db.pool.query('DELETE FROM org_suspensions');
    const lifted = await health.snapshot(60);
    expect(lifted).toMatchObject({ leased: 3, expired: 2 });
    expect(lifted.oldestExpiredSeconds).toBeGreaterThanOrEqual(299);
  });

  it('REQ-780: with only a suspended org holding expired leases, none is reported as expired', async () => {
    const stale = await leased('w-gone', -300);
    await leasedInOther('w-live', 30);
    await db.pool.query('UPDATE runs SET reclaim_count = 1 WHERE id = $1', [stale]);
    await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
    await suspendDefault();
    expect(await health.snapshot(60)).toMatchObject({
      leased: 2,
      expired: 0,
      oldestExpiredSeconds: null,
      reclaimed: 1,
      due: 1,
    });
  });

  it('REQ-780: the replaced snapshot keeps its definer, pinned search path and api-only grant', async () => {
    const fn = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
        WHERE oid = 'relay_health_snapshot(double precision)'::regprocedure`,
    );
    expect(fn.rows[0]?.definer).toBe(true);
    expect(fn.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
    await leasedInOther('w-gone', -90);
    await suspendDefault();
    await asApi('ws_other', async (c) => {
      const res = await c.query<{ expired: string }>(
        'SELECT expired FROM relay_health_snapshot(60)',
      );
      expect(res.rows[0]?.expired).toBe('1');
    });
  });
});

describe('Last backup (REQ-433)', () => {
  it('REQ-433: the newest recorded backup is read through the function; none is null', async () => {
    await db.pool.query('DELETE FROM backup_records');
    expect(await health.lastBackup()).toBeNull();
    await db.pool.query(
      `INSERT INTO backup_records (kind, finished_at, bytes) VALUES
         ('dump', now() - interval '2 days', 10),
         ('pitr_base', now() - interval '1 hour', 4096),
         ('dump', now() - interval '3 hours', 20)`,
    );
    const last = await health.lastBackup();
    expect(last).toMatchObject({ kind: 'pitr_base', bytes: 4096 });
    if (last === null || last === 'unavailable') throw new Error('expected a backup');
    expect(last.finishedAt).toBeInstanceOf(Date);
    await asApi('ws_other', async (c) => {
      const res = await c.query<{ kind: string }>('SELECT kind FROM relay_last_backup()');
      expect(res.rows).toEqual([{ kind: 'pitr_base' }]);
    });
  });

  it('REQ-433: the table refuses unknown kinds and empty files, and only the api may run the read', async () => {
    await expect(
      db.pool.query(`INSERT INTO backup_records (kind, bytes) VALUES ('snapshot', 1)`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`INSERT INTO backup_records (kind, bytes) VALUES ('dump', 0)`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApi('ws_default', (c) => c.query('SELECT 1 FROM backup_records')),
    ).rejects.toMatchObject({ code: '42501' });
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'relay_last_backup()', 'EXECUTE') AS ok
         FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge']) r ORDER BY 1`,
    );
    expect(res.rows).toEqual([
      { role: 'relay_api', ok: true },
      { role: 'relay_purge', ok: false },
      { role: 'relay_worker', ok: false },
    ]);
  });

  it('REQ-433: a database without the backup migration reads as unavailable, not an error', async () => {
    await db.pool.query('ALTER FUNCTION relay_last_backup() RENAME TO relay_last_backup_hidden');
    try {
      expect(await health.lastBackup()).toBe('unavailable');
    } finally {
      await db.pool.query('ALTER FUNCTION relay_last_backup_hidden() RENAME TO relay_last_backup');
    }
  });
});
