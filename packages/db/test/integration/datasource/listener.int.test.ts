import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { JOB_READY_CHANNEL, startListener, type Listener } from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-236: the jobs_wake trigger and the LISTEN session that hears it.

let tdb: TestDatabase;
let wf: string;
beforeAll(async () => {
  tdb = await createTestDatabase();
  wf = await insertWorkflow(tdb.pool);
});
afterAll(async () => {
  await tdb.drop();
});

function listen(name: string): {
  listener: Listener;
  notes: () => number;
  ups: () => number;
  downs: () => number;
} {
  let notes = 0;
  let ups = 0;
  let downs = 0;
  const listener = startListener(
    {
      connectionString: tdb.url,
      applicationName: name,
      minBackoffMs: 50,
      maxBackoffMs: 200,
      checkMs: 200,
    },
    JOB_READY_CHANNEL,
    {
      onNotify: () => {
        notes += 1;
      },
      onUp: () => {
        ups += 1;
      },
      onDown: () => {
        downs += 1;
      },
    },
  );
  return { listener, notes: () => notes, ups: () => ups, downs: () => downs };
}

/** Lets anything in flight arrive, then reads the count. */
async function settled(read: () => number): Promise<number> {
  await new Promise((r) => setTimeout(r, 300));
  return read();
}

describe('job wake-up listener', () => {
  it('REQ-236: a job due now notifies at commit; a later, parked or rolled back one does not', async () => {
    const l = listen('relay-test-listen-a');
    try {
      await vi.waitFor(() => {
        expect(l.listener.listening()).toBe(true);
      });
      // One catch-up wake on connect.
      expect(await settled(l.notes)).toBe(1);
      await insertQueuedRun(tdb.pool, { workflowId: wf });
      await vi.waitFor(() => {
        expect(l.notes()).toBe(2);
      });
      await insertQueuedRun(tdb.pool, { workflowId: wf, runAtOffsetMs: 60_000 });
      expect(await settled(l.notes)).toBe(2);
      const client = await tdb.pool.connect();
      try {
        await client.query('BEGIN');
        const runId = await insertQueuedRunIn(client);
        await client.query(`UPDATE jobs SET state = 'parked' WHERE run_id = $1`, [runId]);
        await client.query('ROLLBACK');
        // Several due jobs in one transaction fold into one notification.
        await client.query('BEGIN');
        await insertQueuedRunIn(client);
        await insertQueuedRunIn(client);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      expect(await settled(l.notes)).toBe(3);
      // A parked job approved (ready again, due now) wakes too.
      const parked = await insertQueuedRun(tdb.pool, { workflowId: wf, runAtOffsetMs: 60_000 });
      await tdb.pool.query(`UPDATE jobs SET state = 'parked' WHERE run_id = $1`, [parked]);
      expect(await settled(l.notes)).toBe(3);
      await tdb.pool.query(`UPDATE jobs SET state = 'ready', run_at = now() WHERE run_id = $1`, [
        parked,
      ]);
      await vi.waitFor(() => {
        expect(l.notes()).toBe(4);
      });
    } finally {
      await l.listener.stop();
    }
  });

  it('REQ-236: a killed session reconnects, wakes once for what it missed, and stop ends it', async () => {
    const l = listen('relay-test-listen-b');
    try {
      await vi.waitFor(() => {
        expect(l.listener.listening()).toBe(true);
      });
      await tdb.pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`,
        ['relay-test-listen-b'],
      );
      await vi.waitFor(
        () => {
          expect(l.downs()).toBeGreaterThanOrEqual(1);
          expect(l.ups()).toBe(2);
          expect(l.listener.listening()).toBe(true);
        },
        { timeout: 10_000 },
      );
      expect(l.notes()).toBe(2);
      await insertQueuedRun(tdb.pool, { workflowId: wf });
      await vi.waitFor(() => {
        expect(l.notes()).toBe(3);
      });
    } finally {
      await l.listener.stop();
    }
    expect(l.listener.listening()).toBe(false);
    const left = await tdb.pool.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1`,
      ['relay-test-listen-b'],
    );
    expect(left.rows[0]).toEqual({ n: 0 });
  });

  it('REQ-236: an unreachable server is retried with backoff and never throws', async () => {
    const dead = new URL(tdb.url);
    dead.port = '1';
    let downs = 0;
    const listener = startListener(
      {
        connectionString: dead.toString(),
        applicationName: 'x',
        minBackoffMs: 20,
        maxBackoffMs: 40,
      },
      JOB_READY_CHANNEL,
      {
        onNotify: () => undefined,
        onUp: () => undefined,
        onDown: () => {
          downs += 1;
        },
      },
    );
    await vi.waitFor(() => {
      expect(downs).toBeGreaterThanOrEqual(2);
    });
    expect(listener.listening()).toBe(false);
    await listener.stop();
  });
});

async function insertQueuedRunIn(client: {
  query: (text: string, values?: unknown[]) => Promise<{ rows: { id: string }[] }>;
}): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
     SELECT 'run_' || md5(random()::text), w.id, w.definition, 'queued', 'manual', '{}', md5(random()::text)
     FROM workflows w WHERE w.id = $1 RETURNING id`,
    [wf],
  );
  const id = rows[0]?.id ?? '';
  await client.query(`INSERT INTO jobs (run_id, state, run_at) VALUES ($1, 'ready', now())`, [id]);
  return id;
}
