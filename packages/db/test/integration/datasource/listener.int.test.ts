import { createServer, connect as tcpConnect, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { createPostgresJobWake, JOB_READY_CHANNEL, startListener, type Listener } from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { jobWakeContract } from '../../../../../test/harness/platform-contract.js';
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
  it('REQ-236: a job due now notifies at commit; a later, parked, rolled back or not yet credited one does not', async () => {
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
      // D-404: due means run_at plus the priority credit, for the wake as for the claim.
      const credited = await insertQueuedRun(tdb.pool, { workflowId: wf, runAtOffsetMs: 60_000 });
      await tdb.pool.query(
        `UPDATE jobs SET priority_ms = 60000, run_at = now() - interval '30 seconds' WHERE run_id = $1`,
        [credited],
      );
      expect(await settled(l.notes)).toBe(4);
      await tdb.pool.query(
        `UPDATE jobs SET run_at = now() - interval '60 seconds' WHERE run_id = $1`,
        [credited],
      );
      await vi.waitFor(() => {
        expect(l.notes()).toBe(5);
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

  it('REQ-236: stop() during a connect that hangs waits at most the connect timeout, and nothing retries after', async () => {
    // Accepts and then says nothing, like a firewall that drops replies.
    const held: Socket[] = [];
    const silent = createServer((sock) => held.push(sock));
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const address = silent.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    let downs = 0;
    const listener = startListener(
      {
        connectionString: `postgres://relay:relay@127.0.0.1:${String(port)}/relay`,
        applicationName: 'x',
        connectionTimeoutMs: 500,
        minBackoffMs: 10,
        maxBackoffMs: 20,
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
      expect(held).toHaveLength(1);
    });
    const started = Date.now();
    await listener.stop();
    expect(Date.now() - started).toBeLessThan(1_500);
    await new Promise((r) => setTimeout(r, 100));
    expect(downs).toBe(0);
    expect(held).toHaveLength(1);
    for (const sock of held) sock.destroy();
    await new Promise<void>((r) =>
      silent.close(() => {
        r();
      }),
    );
  });

  it('REQ-236: a URL naming a missing CA file is retried, never thrown', async () => {
    const bad = new URL(tdb.url);
    bad.searchParams.set('sslrootcert', '/nonexistent/ca.pem');
    let downs = 0;
    const listener = startListener(
      {
        connectionString: bad.toString(),
        applicationName: 'x',
        minBackoffMs: 10,
        maxBackoffMs: 20,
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
    await listener.stop();
  });

  it('REQ-236: the ping notices a link that went silent and the session comes back', async () => {
    // A TCP relay to Postgres that can be frozen: sockets stay open, nothing passes.
    const pg = new URL(tdb.url);
    let frozen = false;
    const pairs: Socket[][] = [];
    const relay = createServer((client) => {
      const server = tcpConnect(Number(pg.port), pg.hostname);
      pairs.push([client, server]);
      client.on('data', (b) => {
        if (!frozen) server.write(b);
      });
      server.on('data', (b) => {
        if (!frozen) client.write(b);
      });
      const close = (): void => {
        client.destroy();
        server.destroy();
      };
      client.on('error', close);
      server.on('error', close);
      client.on('close', close);
      server.on('close', close);
    });
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
    const address = relay.address();
    const via = new URL(tdb.url);
    via.hostname = '127.0.0.1';
    via.port = String(typeof address === 'object' && address !== null ? address.port : 0);
    let ups = 0;
    let downs = 0;
    const listener = startListener(
      {
        connectionString: via.toString(),
        applicationName: 'relay-test-listen-c',
        connectionTimeoutMs: 300,
        checkMs: 100,
        minBackoffMs: 20,
        maxBackoffMs: 40,
      },
      JOB_READY_CHANNEL,
      {
        onNotify: () => undefined,
        onUp: () => {
          ups += 1;
        },
        onDown: () => {
          downs += 1;
        },
      },
    );
    try {
      await vi.waitFor(() => {
        expect(ups).toBe(1);
      });
      frozen = true;
      await vi.waitFor(
        () => {
          expect(downs).toBeGreaterThanOrEqual(1);
          expect(listener.listening()).toBe(false);
        },
        { timeout: 5_000 },
      );
      for (const [c, srv] of pairs) {
        c?.destroy();
        srv?.destroy();
      }
      frozen = false;
      await vi.waitFor(
        () => {
          expect(ups).toBe(2);
          expect(listener.listening()).toBe(true);
        },
        { timeout: 5_000 },
      );
    } finally {
      await listener.stop();
      for (const [c, srv] of pairs) {
        c?.destroy();
        srv?.destroy();
      }
      await new Promise<void>((r) =>
        relay.close(() => {
          r();
        }),
      );
    }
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

describe('REQ-586a: Postgres job wake contract', () => {
  jobWakeContract(() => ({
    listen: createPostgresJobWake({
      connectionString: tdb.url,
      applicationName: 'relay-test-wake-contract',
    }),
    publish: () => insertQueuedRun(tdb.pool, { workflowId: wf }),
    observePayloads: async () => {
      const client = new pg.Client({
        connectionString: tdb.url,
        connectionTimeoutMillis: 2_000,
        query_timeout: 2_000,
      });
      const payloads: (string | undefined)[] = [];
      client.on('notification', (msg) => {
        if (msg.channel === JOB_READY_CHANNEL) payloads.push(msg.payload);
      });
      try {
        await client.connect();
        await client.query(`LISTEN ${JOB_READY_CHANNEL}`);
        return { payloads, stop: () => client.end() };
      } catch (err) {
        await client.end();
        throw err;
      }
    },
  }));
});
