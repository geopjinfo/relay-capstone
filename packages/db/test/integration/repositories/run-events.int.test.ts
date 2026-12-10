import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPostgresEventBus,
  createPool,
  createRepositories,
  createRunEventRepository,
  createUnitOfWork,
  FEED_START,
  DEFAULT_WORKSPACE_ID,
  type Repositories,
  type RunEvent,
  type RunEventPosition,
  type RunEventRepository,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { eventBusContract } from '../../../../../test/harness/platform-contract.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-235, D-335: every run status change writes its event in the same transaction, and a
// reader paging on (xact_id, id) below the oldest running transaction never skips one.

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let events: RunEventRepository;
let wf: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const kysely = createDb(pool);
  uow = createUnitOfWork(kysely, createRepositories);
  events = createRunEventRepository(kysely);
  wf = await insertWorkflow(db.pool);
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM run_events');
  await db.pool.query('DELETE FROM run_event_cursors');
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

/** Every event after `from`, page by page. */
async function drain(from: RunEventPosition = FEED_START, page = 1000): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  let at = from;
  for (;;) {
    const batch = await events.after(at, page);
    out.push(...batch);
    const last = batch.at(-1);
    if (last === undefined) return out;
    at = last.position;
  }
}

/**
 * Every event after `from` once `done` holds. The watermark is cluster-wide, so another test
 * file's open transaction on the same server can hold the feed back for a moment.
 */
async function drainUntil(
  done: (got: RunEvent[]) => boolean,
  from: RunEventPosition = FEED_START,
  page = 1000,
): Promise<RunEvent[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const got = await drain(from, page);
    if (done(got)) return got;
    if (Date.now() > deadline) throw new Error(`feed stalled at ${String(got.length)} events`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const atLeast = (n: number) => (got: RunEvent[]) => got.length >= n;

const setStatus = (runId: string, status: string, extra = ''): Promise<unknown> =>
  db.pool.query(`UPDATE runs SET status = $2${extra} WHERE id = $1`, [runId, status]);

describe('run events outbox', () => {
  it('REQ-235: insert and each status change write one event with the next seq; other updates write none', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await setStatus(runId, 'running');
    await db.pool.query(`UPDATE runs SET current_node_id = 'n2' WHERE id = $1`, [runId]);
    await setStatus(runId, 'running');
    await setStatus(runId, 'waiting_approval', ", current_node_id = 'gate'");
    await setStatus(runId, 'running');
    await setStatus(
      runId,
      'failed',
      `, finished_at = now(), error = '{"code":"step_failed","message":"m"}'::jsonb`,
    );

    const got = (await drainUntil(atLeast(5))).filter((e) => e.runId === runId);
    expect(got.map((e) => [e.seq, e.fromStatus, e.toStatus])).toEqual([
      [1, null, 'queued'],
      [2, 'queued', 'running'],
      [3, 'running', 'waiting_approval'],
      [4, 'waiting_approval', 'running'],
      [5, 'running', 'failed'],
    ]);
    expect(got[2]).toMatchObject({ currentNodeId: 'gate', workflowId: wf, errorCode: null });
    expect(got[4]?.errorCode).toBe('step_failed');
    expect(got.every((e) => e.workspaceId === 'ws_default')).toBe(true);
    const seq = await db.pool.query<{ event_seq: number }>(
      'SELECT event_seq FROM runs WHERE id = $1',
      [runId],
    );
    expect(seq.rows[0]?.event_seq).toBe(5);
  });

  it('REQ-467: each event carries the WAL timeline it was written on; older rows read without one', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await setStatus(runId, 'running');
    const now = await db.pool.query<{ t: number }>(
      `SELECT ('x' || left(pg_walfile_name(pg_current_wal_lsn()), 8))::bit(32)::integer AS t`,
    );
    const timeline = now.rows[0]?.t;
    expect(timeline).toBeGreaterThanOrEqual(1);
    const got = (await drainUntil(atLeast(2))).filter((e) => e.runId === runId);
    expect(got.map((e) => e.timeline)).toEqual([timeline, timeline]);
    const scoped = await createUnitOfWork(createDb(pool), createRepositories, {
      workspaceId: 'ws_default',
    }).transaction(async (r) => ({
      ok: true,
      e: await r.runEvents.afterInWorkspace(FEED_START, 1000),
    }));
    expect(scoped.e.filter((e) => e.runId === runId).map((e) => e.timeline)).toEqual([
      timeline,
      timeline,
    ]);
    // A row from before the column, and one written after a restore moved to a new timeline.
    await db.pool.query(
      `UPDATE run_events SET timeline = CASE WHEN seq = 1 THEN NULL ELSE 7 END WHERE run_id = $1`,
      [runId],
    );
    const later = (await drain()).filter((e) => e.runId === runId);
    expect(later[0]).not.toHaveProperty('timeline');
    expect(later[1]?.timeline).toBe(7);
  });

  it('REQ-235: a rolled-back change leaves no event', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [runId]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(
      (await drainUntil(atLeast(1))).filter((e) => e.runId === runId).map((e) => e.toStatus),
    ).toEqual(['queued']);
  });

  it('REQ-235: a change rolled back to a savepoint leaves no event; a released one keeps the top-level transaction id', async () => {
    const kept = await insertQueuedRun(db.pool, { workflowId: wf });
    const undone = await insertQueuedRun(db.pool, { workflowId: wf });
    await drainUntil(atLeast(2));
    const client = await db.pool.connect();
    let top: string | undefined;
    try {
      await client.query('BEGIN');
      top =
        (await client.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x')).rows[0]?.x ??
        '';
      await client.query('SAVEPOINT a');
      await client.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [kept]);
      await client.query('RELEASE SAVEPOINT a');
      await client.query('SAVEPOINT b');
      await client.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [undone]);
      await client.query('ROLLBACK TO SAVEPOINT b');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const got = await drainUntil(atLeast(3));
    expect(got.filter((e) => e.runId === undone).map((e) => e.toStatus)).toEqual(['queued']);
    const running = got.filter((e) => e.runId === kept && e.toStatus === 'running');
    expect(running.map((e) => e.position.xactId)).toEqual([top]);
  });

  it('REQ-235: the backlog age counts events the watermark still holds back', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const at = (await drainUntil(atLeast(1))).at(-1)?.position ?? FEED_START;
    expect(await events.backlogSeconds(at)).toBe(0);
    const slow = await db.pool.connect();
    try {
      await slow.query('BEGIN');
      await slow.query('SELECT pg_current_xact_id()');
      await setStatus(runId, 'running');
      await new Promise((r) => setTimeout(r, 1_100));
      expect(await events.after(at, 10)).toEqual([]);
      expect(await events.backlogSeconds(at)).toBeGreaterThanOrEqual(1);
      await slow.query('COMMIT');
    } finally {
      slow.release();
    }
  });

  it('REQ-235: a cursor ahead of the server transaction ids is refused, not silently passed', async () => {
    await db.pool.query(
      `INSERT INTO run_event_cursors (name, xact_id, event_id) VALUES ('restored', '9000000000'::xid8, 1)`,
    );
    await expect(
      uow.transaction(async (r) => ({ ok: true, at: await r.runEvents.lockCursor('restored') })),
    ).rejects.toMatchObject({ code: 'unexpected_row' });
  });

  it('REQ-235: the claim moves a run to running and writes its event in the same transaction', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const claimed = await uow.transaction(async (r) => ({
      ok: true,
      c: await r.jobs.claimNext('w-events', 60_000),
    }));
    expect(claimed.c?.lease.runId).toBe(runId);
    const got = (await drainUntil(atLeast(2))).filter((e) => e.runId === runId);
    expect(got.map((e) => e.toStatus)).toEqual(['queued', 'running']);
  });

  it('REQ-235: an open transaction holds back every later commit, and nothing is skipped once it commits', async () => {
    const early = await insertQueuedRun(db.pool, { workflowId: wf });
    const late = await insertQueuedRun(db.pool, { workflowId: wf });
    const before = (await drainUntil(atLeast(2))).at(-1)?.position ?? FEED_START;

    // `slow` takes its xid first, writes, and stays open while `fast` writes and commits.
    const slow = await db.pool.connect();
    try {
      await slow.query('BEGIN');
      await slow.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [early]);
      await setStatus(late, 'running');

      // Neither is readable yet: the reader can't know where slow's row will land.
      await new Promise((r) => setTimeout(r, 200));
      expect(await events.after(before, 100)).toEqual([]);
      expect(await events.head()).toEqual(before);

      await slow.query('COMMIT');
    } finally {
      slow.release();
    }
    const got = await drainUntil(atLeast(2), before);
    expect(got.map((e) => e.runId)).toEqual([early, late]);
    // A position strictly grows along the feed.
    const [a, b] = got;
    expect(BigInt(a?.position.xactId ?? 0) < BigInt(b?.position.xactId ?? 0)).toBe(true);
    expect(await events.head()).toEqual(b?.position);
  });

  it('REQ-235: paging resumes exactly after the last position, including inside one transaction', async () => {
    const runs: string[] = [];
    for (let i = 0; i < 3; i++) runs.push(await insertQueuedRun(db.pool, { workflowId: wf }));
    // One transaction, three events with the same xact_id.
    await db.pool.query(`UPDATE runs SET status = 'running' WHERE id = ANY($1)`, [runs]);
    const all = await drainUntil(atLeast(6));
    const one = await drain(FEED_START, 1);
    expect(one).toEqual(all);
    expect(all).toHaveLength(6);
    expect(new Set(all.map((e) => e.position.eventId)).size).toBe(6);
  });

  it('REQ-235: one consumer holds a cursor at a time; a new cursor starts at the head', async () => {
    await insertQueuedRun(db.pool, { workflowId: wf });
    const head = (await drainUntil(atLeast(1))).at(-1)?.position ?? FEED_START;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const first = await uow.transaction(async (r) => ({
        ok: true,
        at: await r.runEvents.lockCursor('deriver'),
      }));
      expect(first.at).toEqual(head);

      // Hold it in another transaction, as a second api process would.
      await client.query('SELECT 1 FROM run_event_cursors WHERE name = $1 FOR UPDATE', ['deriver']);
      const second = await uow.transaction(async (r) => ({
        ok: true,
        at: await r.runEvents.lockCursor('deriver'),
      }));
      expect(second.at).toBeNull();
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const moved = { xactId: head.xactId, eventId: String(BigInt(head.eventId) + 1n) };
    await uow.transaction(async (r) => {
      await r.runEvents.lockCursor('deriver');
      await r.runEvents.saveCursor('deriver', moved);
      return { ok: true };
    });
    const third = await uow.transaction(async (r) => ({
      ok: true,
      at: await r.runEvents.lockCursor('deriver'),
    }));
    expect(third.at).toEqual(moved);
  });

  it('REQ-235: a position that is not two decimal numbers is refused before any query', async () => {
    await expect(events.after({ xactId: '1; DROP', eventId: '0' }, 10)).rejects.toMatchObject({
      code: 'unexpected_row',
    });
    await expect(
      uow.transaction(async (r) => {
        await r.runEvents.saveCursor('nobody', FEED_START);
        return { ok: true };
      }),
    ).rejects.toMatchObject({ code: 'unexpected_row' });
  });

  it('REQ-235: retention deletes only old events every cursor has passed', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await setStatus(runId, 'running');
    const [first, second] = (await drainUntil(atLeast(2))).filter((e) => e.runId === runId);
    await db.pool.query(`UPDATE run_events SET created_at = now() - interval '2 days'`);

    // A cursor still on the first event keeps the second.
    if (first === undefined || second === undefined) throw new Error('events missing');
    await db.pool.query(
      `INSERT INTO run_event_cursors (name, xact_id, event_id) VALUES ('deriver', $1, $2)`,
      [first.position.xactId, first.position.eventId],
    );
    expect(await events.purge(86_400, 100)).toBe(1);
    expect((await drain()).map((e) => e.position)).toEqual([second.position]);

    // Too new to purge, whatever the cursor says.
    await db.pool.query(`UPDATE run_event_cursors SET xact_id = $1, event_id = $2`, [
      second.position.xactId,
      second.position.eventId,
    ]);
    expect(await events.purge(3 * 86_400, 100)).toBe(0);
    expect(await events.purge(86_400, 100)).toBe(1);
    expect(await drain()).toEqual([]);

    // A window under an hour is an hour: with no cursor at all, fresh events stay anyway.
    const fresh = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('DELETE FROM run_event_cursors');
    expect(await events.purge(0, 100)).toBe(0);
    expect((await drainUntil(atLeast(1))).map((e) => e.runId)).toEqual([fresh]);
  });

  it('REQ-235: an event outlives its run until retention takes it', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('DELETE FROM runs WHERE id = $1', [runId]);
    expect((await drainUntil(atLeast(1))).map((e) => e.runId)).toEqual([runId]);
  });

  it('REQ-235: the request read sees only the workspace its transaction set, and nothing without one', async () => {
    const mine = await insertQueuedRun(db.pool, { workflowId: wf });
    const theirs = await insertQueuedRun(db.pool, { workflowId: wf });
    await drainUntil(atLeast(2));
    await db.pool.query(`UPDATE run_events SET workspace_id = 'ws_other' WHERE run_id = $1`, [
      theirs,
    ]);
    const read = async (workspace: string | null): Promise<string[]> => {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE relay_api');
        if (workspace !== null) {
          await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [workspace]);
        }
        const res = await client.query<{ run_id: string }>(
          `SELECT run_id FROM relay_run_events_workspace_after('0'::xid8, 0, 100)`,
        );
        return res.rows.map((r) => r.run_id);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await read('ws_default')).toEqual([mine]);
    expect(await read('ws_other')).toEqual([theirs]);
    expect(await read(null)).toEqual([]);
    const scoped = createUnitOfWork(createDb(pool), createRepositories, {
      workspaceId: 'ws_default',
    });
    const got = await scoped.transaction(async (r) => ({
      ok: true,
      events: await r.runEvents.afterInWorkspace(FEED_START, 100),
    }));
    expect(got.events.map((e) => e.runId)).toEqual([mine]);
    const all = await drain();
    const at = (run: string) => all.find((e) => e.runId === run)?.position ?? FEED_START;
    const has = await scoped.transaction(async (r) => ({
      ok: true,
      mine: await r.runEvents.existsInWorkspace(at(mine)),
      theirs: await r.runEvents.existsInWorkspace(at(theirs)),
      none: await r.runEvents.existsInWorkspace({ xactId: '1', eventId: '1' }),
    }));
    expect(has).toEqual({ ok: true, mine: true, theirs: false, none: false });
  });

  it('REQ-235: the api and worker roles can read events only through the functions and never write them', async () => {
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    for (const role of ['relay_api', 'relay_worker', 'relay_purge']) {
      for (const stmt of [
        'SELECT 1 FROM run_events LIMIT 1',
        `INSERT INTO run_events (workspace_id, run_id, workflow_id, seq, to_status)
         VALUES ('ws_default', 'r', 'w', 1, 'queued')`,
        'DELETE FROM run_events',
      ]) {
        const client = await db.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SET LOCAL ROLE ${role}`);
          await expect(client.query(stmt), `${role}: ${stmt}`).rejects.toMatchObject({
            code: '42501',
          });
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }
      }
    }
    // The worker's status change still writes its event: the trigger runs as the owner.
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await client.query(`SELECT set_config('relay.workspace_id', '*', true)`);
      await client.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [runId]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    // The api reads them through the functions, with no workspace set.
    await drainUntil(atLeast(2));
    const api = await db.pool.connect();
    try {
      await api.query('BEGIN');
      await api.query('SET LOCAL ROLE relay_api');
      const res = await api.query<{ to_status: string }>(
        `SELECT to_status FROM relay_run_events_after('0'::xid8, 0, 100) WHERE run_id = $1`,
        [runId],
      );
      expect(res.rows.map((r) => r.to_status)).toEqual(['queued', 'running']);
    } finally {
      await api.query('ROLLBACK');
      api.release();
    }
  });
});

describe('REQ-586: Postgres event bus contract', () => {
  eventBusContract(() => {
    const kysely = createDb(pool);
    const scoped = createUnitOfWork(kysely, createRepositories, {
      workspaceId: DEFAULT_WORKSPACE_ID,
    });
    return {
      bus: createPostgresEventBus(kysely, scoped),
      async publish() {
        const runIds = [
          await insertQueuedRun(db.pool, { workflowId: wf, input: { private: 'example' } }),
          await insertQueuedRun(db.pool, { workflowId: wf }),
        ];
        const foreignRunId = await insertQueuedRun(db.pool, { workflowId: wf });
        await db.pool.query(`UPDATE run_events SET workspace_id = 'ws_other' WHERE run_id = $1`, [
          foreignRunId,
        ]);
        return { runIds, foreignRunId };
      },
    };
  });
});
