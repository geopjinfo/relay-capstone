import { createServer, type Server } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { orderReset, type TxClient } from '../../src/order-reset.js';

// REQ-585: the demo resets the mock world's refunded orders, only when no demo run is live.
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const ORDERS = ['ord_2001', 'ord_2002', 'ord_2003'];

async function world(opts: { refunded: string[]; resetStatus?: number; resetLands?: boolean }) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method ?? ''} ${req.url ?? ''}`);
    if (req.url === '/admin/reset') {
      if (opts.resetLands === true) opts.refunded.length = 0;
      res.writeHead(opts.resetStatus ?? 200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    // The ledger as the pack's mock world writes it: a refund that was carried out, one it
    // refused, and an email, which never count as a refunded order.
    const entries = [
      ...opts.refunded.map((id, i) => ({
        seq: i + 1,
        action: 'order.refund',
        payload: { order_id: id },
        replayed: false,
        status: 200,
      })),
      { seq: 90, action: 'order.refund', payload: { order_id: 'ord_2002' }, status: 409 },
      { seq: 91, action: 'order.refund', payload: { order_id: 'ord_9999' }, status: 200 },
      { seq: 92, action: 'email.send', payload: { to: 'a@example.com' }, status: 200 },
    ];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ entries, count: entries.length }));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${String(port)}`, calls };
}

function database(live: boolean) {
  const statements: string[] = [];
  let connections = 0;
  let released: (Error | undefined)[] = [];
  const client: TxClient = {
    query(text) {
      statements.push(text);
      const rows = text.startsWith('SELECT 1 FROM runs') && live ? [{ '?column?': 1 }] : [];
      return Promise.resolve({ rows });
    },
    release(err) {
      released = [...released, err];
    },
  };
  return {
    connect: () => {
      connections++;
      return Promise.resolve(client);
    },
    statements,
    connections: () => connections,
    released: () => released,
  };
}

function subject(url: string, db: ReturnType<typeof database>, seen: string[] = []) {
  let resets = 0;
  const reset = orderReset({
    connect: db.connect,
    mockWorldUrl: url,
    orderIds: ORDERS,
    log: pino({ level: 'silent' }),
    beforeReset: () => {
      seen.push(`ledger read after: ${db.statements.at(-1) ?? ''}`);
      return Promise.resolve();
    },
    onReset: () => {
      resets++;
    },
  });
  return { reset, resets: () => resets };
}

describe('REQ-585: the quiet-moment order reset', () => {
  it('REQ-585: does nothing while the ledger holds no carried-out refund of a seeded order', async () => {
    const w = await world({ refunded: [] });
    const db = database(false);
    const s = subject(w.url, db);
    expect(await s.reset.tick()).toBe('not_needed');
    expect(s.reset.pending()).toBe(false);
    expect(db.connections()).toBe(0);
    expect(w.calls).not.toContain('POST /admin/reset');
  });

  it('REQ-585: never resets while a demo run is queued, running or waiting', async () => {
    const w = await world({ refunded: [...ORDERS] });
    const db = database(true);
    const s = subject(w.url, db);
    expect(await s.reset.tick()).toBe('waiting');
    expect(s.reset.pending()).toBe(true);
    expect(w.calls).not.toContain('POST /admin/reset');
    expect(s.resets()).toBe(0);
    expect(db.statements).toEqual([
      'BEGIN',
      `SET LOCAL lock_timeout = '1s'`,
      'LOCK TABLE runs IN SHARE MODE',
      `SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'waiting_approval') LIMIT 1`,
      'ROLLBACK',
    ]);
    expect(db.released()).toEqual([undefined]);
  });

  it('REQ-585: resets under the lock once the showcase order alone is refunded and nothing is live', async () => {
    const w = await world({ refunded: ['ord_2001'] });
    const db = database(false);
    const s = subject(w.url, db);
    expect(await s.reset.tick()).toBe('reset');
    expect(w.calls.at(-1)).toBe('POST /admin/reset');
    // The lock is taken before the check and held until after the reset.
    expect(db.statements).toEqual([
      'BEGIN',
      `SET LOCAL lock_timeout = '1s'`,
      'LOCK TABLE runs IN SHARE MODE',
      `SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'waiting_approval') LIMIT 1`,
      'COMMIT',
    ]);
    expect(s.resets()).toBe(1);
    expect(s.reset.pending()).toBe(false);
  });

  it('REQ-585: a failed reset rolls back, drops the connection and keeps the totals', async () => {
    const w = await world({ refunded: [...ORDERS], resetStatus: 500 });
    const db = database(false);
    const s = subject(w.url, db);
    await expect(s.reset.tick()).rejects.toThrow('mock world reset failed: answered 500');
    expect(db.statements.at(-1)).toBe('ROLLBACK');
    expect(db.released()[0]).toBeInstanceOf(Error);
    expect(s.resets()).toBe(0);
    expect(s.reset.pending()).toBe(true);
  });

  it('REQ-585: reads the ledger under the lock, after the live check and before the reset', async () => {
    const w = await world({ refunded: [...ORDERS] });
    const db = database(false);
    const seen: string[] = [];
    const s = subject(w.url, db, seen);
    await s.reset.tick();
    expect(seen).toEqual([
      `ledger read after: SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'waiting_approval') LIMIT 1`,
    ]);
  });

  it('REQ-585: a reset whose answer was lost still counts once the orders show it landed', async () => {
    const w = await world({ refunded: [...ORDERS], resetStatus: 500, resetLands: true });
    const db = database(false);
    const s = subject(w.url, db);
    expect(await s.reset.tick()).toBe('reset');
    expect(db.statements.at(-1)).toBe('COMMIT');
    expect(s.resets()).toBe(1);
  });

  it('REQ-585: a live run seen under the lock never reads the ledger or resets', async () => {
    const w = await world({ refunded: [...ORDERS] });
    const db = database(true);
    const seen: string[] = [];
    const s = subject(w.url, db, seen);
    await s.reset.tick();
    expect(seen).toEqual([]);
  });
});
