import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createDemoRepository,
  createPool,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  withWorkspace,
  type DemoRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';

let db: TestDatabase;
let apiPool: pg.Pool;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const DAY = 86_400;
let wf: string;

const visitor = (address = 'addr-1') => ({
  id: `dv_${randomUUID()}`,
  tokenHash: sha(randomUUID()),
  addressHash: sha(address),
  ttlSeconds: DAY,
});

/** Runs as the api's login, in a workspace, so the row-level policies apply as in production. */
function asApi<T>(fn: (demo: DemoRepository) => Promise<T>, workspaceId = DEFAULT_WORKSPACE_ID) {
  return withWorkspace(createDb(apiPool), workspaceId, (ex) =>
    fn(createDemoRepository(ex, DEFAULT_SCOPE)),
  );
}

async function added(address = 'addr-1') {
  const v = visitor(address);
  const rec = await asApi((d) => d.addVisitor(v, 100));
  if (rec === null) throw new Error('visitor refused');
  return { ...v, ...rec };
}

async function expire(ids: readonly string[]): Promise<void> {
  await db.pool.query(
    `UPDATE demo_visitors SET created_at = now() - interval '2 days',
       expires_at = now() - interval '1 hour' WHERE id = ANY($1)`,
    [ids],
  );
}

async function visitorCount(id: string): Promise<number> {
  const r = await db.pool.query<{ n: string }>(
    'SELECT count(*) AS n FROM demo_visitors WHERE id = $1',
    [id],
  );
  return Number(r.rows[0]?.n);
}

beforeAll(async () => {
  db = await createTestDatabase();
  wf = await insertWorkflow(db.pool);
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('demo repository', () => {
  it('REQ-486: a visitor is found by its token hash until it expires, and only the hash is stored', async () => {
    const v = visitor();
    const rec = await asApi((d) => d.addVisitor(v, 10));
    expect(rec?.id).toBe(v.id);
    expect((rec?.expiresAt.getTime() ?? 0) - Date.now()).toBeGreaterThan((DAY - 60) * 1_000);
    expect(await asApi((d) => d.visitorFor(v.tokenHash))).toEqual(rec);
    expect(await asApi((d) => d.visitorFor(sha('unknown')))).toBeNull();
    await db.pool.query(
      `UPDATE demo_visitors SET created_at = now() - interval '2 days',
         expires_at = now() - interval '1 second' WHERE id = $1`,
      [v.id],
    );
    expect(await asApi((d) => d.visitorFor(v.tokenHash))).toBeNull();
  });

  it('REQ-486: an address gets at most perHour visitors an hour; older ones do not count', async () => {
    const address = `addr-${randomUUID()}`;
    expect(await asApi((d) => d.addVisitor(visitor(address), 2))).not.toBeNull();
    expect(await asApi((d) => d.addVisitor(visitor(address), 2))).not.toBeNull();
    expect(await asApi((d) => d.addVisitor(visitor(address), 2))).toBeNull();
    // Another address is counted on its own.
    expect(await asApi((d) => d.addVisitor(visitor(`${address}-b`), 2))).not.toBeNull();
    await db.pool.query(
      `UPDATE demo_visitors SET created_at = now() - interval '61 minutes' WHERE address_hash = $1`,
      [sha(address)],
    );
    expect(await asApi((d) => d.addVisitor(visitor(address), 2))).not.toBeNull();
  });

  it('REQ-486: adding a visitor sweeps expired ones with no runs left, and keeps the rest', async () => {
    const withRun = await added();
    const empty = await added();
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    await asApi((d) => d.recordRun(run, withRun.id));
    await expire([withRun.id, empty.id]);
    await added();
    const left = await db.pool.query(
      `SELECT (SELECT count(*) FROM demo_visitors WHERE id = $1) AS kept,
              (SELECT count(*) FROM demo_visitors WHERE id = $2) AS swept,
              (SELECT count(*) FROM demo_runs WHERE run_id = $3) AS link`,
      [withRun.id, empty.id, run],
    );
    expect(left.rows[0]).toEqual({ kept: '1', swept: '0', link: '1' });
    // Just expired, with no runs yet: kept a while, since a start that passed the token check a
    // moment ago may still be about to link its run.
    const fresh = await added();
    await db.pool.query(
      `UPDATE demo_visitors SET created_at = now() - interval '1 day',
         expires_at = now() - interval '1 second' WHERE id = $1`,
      [fresh.id],
    );
    await asApi((d) => d.dropExpired(500));
    expect(await visitorCount(fresh.id)).toBe(1);
  });

  it('REQ-486: the trial sweep sees only runs of expired visitors, oldest first, and drops emptied visitors', async () => {
    const gone = await added();
    const live = await added();
    const older = await insertQueuedRun(db.pool, { workflowId: wf });
    const newer = await insertQueuedRun(db.pool, { workflowId: wf });
    const current = await insertQueuedRun(db.pool, { workflowId: wf });
    await asApi((d) => d.recordRun(older, gone.id));
    await asApi((d) => d.recordRun(newer, gone.id));
    await asApi((d) => d.recordRun(current, live.id));
    await db.pool.query(
      `UPDATE demo_runs SET created_at = now() - interval '1 hour' WHERE run_id = $1`,
      [older],
    );
    await db.pool.query(`UPDATE runs SET status = 'waiting_approval' WHERE id = $1`, [newer]);
    await expire([gone.id]);
    const expired = (await asApi((d) => d.expiredRuns(100))).filter((r) =>
      [older, newer, current].includes(r.runId),
    );
    expect(expired).toEqual([
      { runId: older, status: 'queued', cancelRequested: false },
      { runId: newer, status: 'waiting_approval', cancelRequested: false },
    ]);
    expect(await asApi((d) => d.expiredRuns(1))).toHaveLength(1);
    // With runs left the visitor stays; once they are gone it goes, and a live one never does.
    await asApi((d) => d.dropExpired(500));
    expect(await visitorCount(gone.id)).toBe(1);
    await db.pool.query(`DELETE FROM runs WHERE id = ANY($1)`, [[older, newer]]);
    expect(await asApi((d) => d.dropExpired(500))).toBeGreaterThanOrEqual(1);
    expect(await visitorCount(gone.id)).toBe(0);
    expect(await visitorCount(live.id)).toBe(1);
  });

  it('REQ-486: a visitor reads only the runs it started, newest first, and counts its starts', async () => {
    const a = await added();
    const b = await added();
    const first = await insertQueuedRun(db.pool, { workflowId: wf });
    const second = await insertQueuedRun(db.pool, { workflowId: wf });
    const theirs = await insertQueuedRun(db.pool, { workflowId: wf });
    await asApi((d) => d.recordRun(first, a.id));
    await asApi((d) => d.recordRun(second, a.id));
    await asApi((d) => d.recordRun(theirs, b.id));
    await db.pool.query(
      `UPDATE demo_runs SET created_at = now() - interval '2 hours' WHERE run_id = $1`,
      [first],
    );
    const runs = await asApi((d) => d.runsOf(a.id, 10));
    expect(runs.map((r) => r.runId)).toEqual([second, first]);
    expect(runs[0]).toMatchObject({ workflowId: wf, status: 'queued', finishedAt: null });
    expect(await asApi((d) => d.runsOf(a.id, 1))).toHaveLength(1);
    expect(await asApi((d) => d.owns(a.id, first))).toBe(true);
    expect(await asApi((d) => d.owns(a.id, theirs))).toBe(false);
    expect(await asApi((d) => d.startsSince(a.id, 3_600))).toBe(1);
    expect(await asApi((d) => d.startsSince(a.id, 3 * 3_600))).toBe(2);
  });

  it('REQ-486: the pool counts recent demo runs that are queued or running, not parked ones', async () => {
    const before = await asApi((d) => d.activeRuns(DAY));
    const v = await added();
    const live = await insertQueuedRun(db.pool, { workflowId: wf });
    const done = await insertQueuedRun(db.pool, { workflowId: wf });
    const stale = await insertQueuedRun(db.pool, { workflowId: wf });
    const parked = await insertQueuedRun(db.pool, { workflowId: wf });
    for (const r of [live, done, stale, parked]) await asApi((d) => d.recordRun(r, v.id));
    await db.pool.query(`UPDATE runs SET status = 'waiting_approval' WHERE id = $1`, [parked]);
    await db.pool.query(
      `UPDATE runs SET status = 'succeeded', started_at = now(), finished_at = now() WHERE id = $1`,
      [done],
    );
    await db.pool.query(
      `UPDATE demo_runs SET created_at = now() - interval '2 days' WHERE run_id = $1`,
      [stale],
    );
    expect(await asApi((d) => d.activeRuns(DAY))).toBe(before + 1);
  });

  it('REQ-486: a link must name a run and visitor of its own workspace', async () => {
    const v = await added();
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')
       ON CONFLICT DO NOTHING`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO demo_runs (run_id, workspace_id, visitor_id) VALUES ($1, 'ws_other', $2)`,
        [run, v.id],
      ),
    ).rejects.toThrow(/demo_runs_(run_id|visitor_id)_workspace_id_fkey/);
  });

  it('REQ-486: another workspace sees none of these rows', async () => {
    const v = await added();
    const run = await insertQueuedRun(db.pool, { workflowId: wf });
    await asApi((d) => d.recordRun(run, v.id));
    expect(await asApi((d) => d.visitorFor(v.tokenHash), 'ws_other')).toBeNull();
    expect(await asApi((d) => d.owns(v.id, run), 'ws_other')).toBe(false);
  });
});
