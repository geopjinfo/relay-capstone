import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { orderReset } from '../../src/order-reset.js';

// REQ-585 part four against real Postgres: the share lock holds new runs back until the reset
// is done, and a live run stops the reset.
let db: TestDatabase;
let server: Server;
let url = '';
let resetCalls = 0;
// The reset handler waits on this, so a test can act while the lock is held.
let releaseReset: () => void = () => undefined;
let resetReached: () => void = () => undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  server = createServer((req, res) => {
    if (req.url === '/admin/reset') {
      resetCalls++;
      resetReached();
      new Promise<void>((r) => {
        releaseReset = r;
      })
        .then(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        })
        .catch(() => undefined);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        entries: [{ action: 'order.refund', payload: { order_id: 'ord_2001' }, status: 200 }],
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  url = `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}`;
});

afterAll(async () => {
  server.close();
  await db.drop();
});

async function workflow(): Promise<string> {
  const id = `wf_${randomUUID().slice(0, 8)}`;
  const definition = {
    id,
    name: 'Reset test',
    trigger: { type: 'manual' },
    entry: 'a',
    nodes: [{ id: 'a', type: 'delay', params: { seconds: 1 }, next: null }],
  };
  await db.pool.query(
    `INSERT INTO workflows (id, name, definition, status) VALUES ($1, 'Reset test', $2, 'draft')`,
    [id, definition],
  );
  return id;
}

async function insertRun(workflowId: string, status: string): Promise<string> {
  const id = `run_${randomUUID()}`;
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
     SELECT $1, w.id, w.definition, $3, 'manual', '{}', $4 FROM workflows w WHERE w.id = $2`,
    [id, workflowId, status, randomUUID().replaceAll('-', '')],
  );
  return id;
}

function subject() {
  return orderReset({
    connect: () => db.pool.connect(),
    mockWorldUrl: url,
    orderIds: ['ord_2001'],
    log: pino({ level: 'silent' }),
    onReset: () => undefined,
  });
}

describe('REQ-585: the quiet-moment order reset on Postgres', () => {
  it('REQ-585: a queued or running run stops the reset', async () => {
    const wf = await workflow();
    for (const status of ['queued', 'running']) {
      const id = await insertRun(wf, status);
      expect(await subject().tick(), status).toBe('waiting');
      await db.pool.query(
        `UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id = $1`,
        [id],
      );
    }
    expect(resetCalls).toBe(0);
  });

  it('REQ-585: a run parked for an approval holds the reset only while one of its sends is in flight', async () => {
    const wf = await workflow();
    const id = await insertRun(wf, 'waiting_approval');
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
       VALUES ($1, 1, 'refund', 'order_action', 'dispatching', $1 || ':1')`,
      [id],
    );
    // A send whose outcome isn't recorded yet could be sent again under its key: wait.
    expect(await subject().tick()).toBe('waiting');
    await db.pool.query(
      `UPDATE steps SET status = 'retry_wait', next_attempt_at = now() WHERE run_id = $1`,
      [id],
    );
    expect(await subject().tick()).toBe('waiting');
    await db.pool.query(
      `UPDATE steps SET status = 'succeeded', next_attempt_at = NULL WHERE run_id = $1`,
      [id],
    );
    // Every send of the parked run has an outcome, and what it sends after the approval goes out
    // under a new key: the reset goes ahead without waiting for the visitor to decide.
    const reached = new Promise<void>((r) => {
      resetReached = r;
    });
    const tick = subject().tick();
    await reached;
    // The approval moves the run on by writing `runs`, so it can't start a send mid-reset.
    let approved = false;
    const approve = db.pool
      .query(`UPDATE runs SET status = 'queued' WHERE id = $1`, [id])
      .then(() => {
        approved = true;
      });
    await new Promise((r) => setTimeout(r, 300));
    expect(approved).toBe(false);
    releaseReset();
    expect(await tick).toBe('reset');
    await approve;
    expect(approved).toBe(true);
    expect(resetCalls).toBe(1);
    resetCalls = 0;
    await db.pool.query(`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
      id,
    ]);
  });

  it('REQ-585: a new run waits for the reset to finish before it is written', async () => {
    const wf = await workflow();
    const reached = new Promise<void>((r) => {
      resetReached = r;
    });
    const tick = subject().tick();
    await reached;
    let inserted = false;
    const insert = insertRun(wf, 'queued').then(() => {
      inserted = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    // Held back by the share lock while the reset call is open.
    expect(inserted).toBe(false);
    releaseReset();
    expect(await tick).toBe('reset');
    await insert;
    expect(inserted).toBe(true);
    expect(resetCalls).toBe(1);
  });
});
