import type { Logger } from 'pino';

/** One connection held for a transaction; `pg.PoolClient` fits. */
export interface TxClient {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
  release(err?: Error): void;
}

export interface OrderResetOptions {
  /** Checks out one connection; `pg.Pool.connect` fits. */
  readonly connect: () => Promise<TxClient>;
  readonly mockWorldUrl: string;
  /** The orders the mock world seeds; each refunds once until it is reset. */
  readonly orderIds: readonly string[];
  /** Every this many ticks the ledger is read from the start (default 20). */
  readonly rereadEvery?: number;
  readonly log: Logger;
  /** Called under the lock just before a reset, so the counters see the ledger's last entries. */
  readonly beforeReset?: () => Promise<unknown>;
  /** Called after a reset, so the demo counters can keep their totals across it. */
  readonly onReset: () => void;
  readonly timeoutMs?: number;
}

export type ResetTick = 'not_needed' | 'waiting' | 'reset';

// The runs that could send again under a key the mock world already holds, which a reset would
// forget: any queued or running run, and a run parked for an approval while one of its sends is
// still `dispatching` or waiting to retry. A parked run whose sends all have an outcome sends only
// new keys after the approval, and the approval itself writes `runs` (which the lock holds back),
// so it no longer holds the reset until its visitor decides (D-1932).
export const LIVE = `SELECT 1 FROM runs r WHERE r.status IN ('queued', 'running') OR (r.status = 'waiting_approval' AND EXISTS (SELECT 1 FROM steps s WHERE s.run_id = r.id AND s.status IN ('dispatching', 'retry_wait'))) LIMIT 1`;

/**
 * Keeps the refund showcase working on a long-lived demo (REQ-585, D-1607). The mock world
 * refunds each seeded order once, and the showcase always refunds the same sample order, so
 * once any of them is refunded it is reset (D-1609), but only at a quiet moment: with no demo run that could send
 * again under a key the reset would forget (D-1932). The check and the reset happen under a
 * SHARE lock on `runs`, which holds back any new run (or recovered child) until the reset is
 * done, so no send can start between the check and the reset.
 */
export function orderReset(opts: OrderResetOptions) {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  // Admin routes get no demo latency, so the reset answers at once; the lock stays short.
  const resetTimeoutMs = 1_000;
  let pending = false;

  // The ledger, not GET /orders: admin routes skip the demo latency, so a tick takes
  // milliseconds and can run every few seconds (D-1710). A cursor keeps each read to the new
  // entries; a reset empties the ledger and restarts its numbering, so the cursor goes back to 0.
  let cursor = 0;
  let refunded = false;
  // Read from the start now and then too: a mock world that restarted numbers its ledger from 1
  // again, and a cursor past that would miss its refunds.
  const rereadEvery = opts.rereadEvery ?? 20;
  let reads = 0;

  /** Seeded-order refunds that were carried out (2xx) among the entries after `since`. */
  async function readLedger(since: number): Promise<{ refund: boolean; lastSeq: number }> {
    const res = await fetch(`${opts.mockWorldUrl}/admin/ledger?since=${String(since)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`mock world ledger answered ${String(res.status)}`);
    const body: unknown = await res.json();
    const entries: unknown =
      typeof body === 'object' && body !== null ? Reflect.get(body, 'entries') : null;
    if (!Array.isArray(entries)) throw new Error('mock world ledger has no entries list');
    let refund = false;
    let lastSeq = since;
    for (const e of entries) {
      if (typeof e !== 'object' || e === null) continue;
      const seq: unknown = Reflect.get(e, 'seq');
      if (typeof seq === 'number' && seq > lastSeq) lastSeq = seq;
      const status: unknown = Reflect.get(e, 'status');
      const payload: unknown = Reflect.get(e, 'payload');
      const order: unknown =
        typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'order_id') : null;
      if (
        Reflect.get(e, 'action') === 'order.refund' &&
        typeof status === 'number' &&
        status >= 200 &&
        status < 300 &&
        typeof order === 'string' &&
        opts.orderIds.includes(order)
      )
        refund = true;
    }
    return { refund, lastSeq };
  }

  async function anyRefunded(): Promise<boolean> {
    if (++reads % rereadEvery === 0) afterReset();
    const read = await readLedger(cursor);
    cursor = read.lastSeq;
    refunded ||= read.refund;
    return refunded;
  }

  function afterReset(): void {
    cursor = 0;
    refunded = false;
  }

  async function tick(): Promise<ResetTick> {
    if (!(await anyRefunded())) {
      pending = false;
      return 'not_needed';
    }
    pending = true;
    const client = await opts.connect();
    let failed: Error | undefined;
    try {
      // A plain read first: while a run is live, don't queue for the lock every tick, since a
      // queued SHARE request holds back every later write to runs.
      if ((await client.query(LIVE)).rows.length > 0) return 'waiting';
      await client.query('BEGIN');
      // Never queue behind a busy writer: a later tick tries again.
      await client.query(`SET LOCAL lock_timeout = '1s'`);
      await client.query('LOCK TABLE runs IN SHARE MODE');
      const live = await client.query(LIVE);
      if (live.rows.length > 0) {
        await client.query('ROLLBACK');
        return 'waiting';
      }
      await opts.beforeReset?.();
      // The network calls under the lock, each bounded by a short timeout.
      let landed = false;
      let why = 'no answer';
      try {
        const res = await fetch(`${opts.mockWorldUrl}/admin/reset`, {
          method: 'POST',
          signal: AbortSignal.timeout(resetTimeoutMs),
        });
        landed = res.ok;
        why = `answered ${String(res.status)}`;
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
      // A reset whose answer was lost may still have landed: an emptied ledger tells.
      if (!landed)
        landed = !(await readLedger(0)
          .then((r) => r.refund)
          .catch(() => true));
      if (!landed) throw new Error(`mock world reset failed: ${why}`);
      // The ledger is empty now, whatever happens to the COMMIT.
      afterReset();
      await client.query('COMMIT');
      pending = false;
      opts.onReset();
      opts.log.warn('mock world reset: a seeded order was refunded and no demo run was live');
      return 'reset';
    } catch (err) {
      failed = err instanceof Error ? err : new Error(String(err));
      await client.query('ROLLBACK').catch(() => undefined);
      throw failed;
    } finally {
      client.release(failed);
    }
  }

  return {
    tick,
    /** True while a seeded order is refunded and the reset waits for a quiet moment. */
    pending: (): boolean => pending,
    /** Ticks every `everyMs`; a failed tick is logged and the next one tries again. */
    every(everyMs: number): () => void {
      let running = false;
      const run = (): void => {
        if (running) return;
        running = true;
        tick()
          .catch((err: unknown) => {
            opts.log.warn({ err }, 'mock world order reset check failed');
          })
          .finally(() => {
            running = false;
          });
      };
      run();
      const timer = setInterval(run, everyMs);
      timer.unref();
      return () => {
        clearInterval(timer);
      };
    },
  };
}

export type OrderReset = ReturnType<typeof orderReset>;
