import type { RunEvent, RunEventPosition, RunEventRepository, UnitOfWork } from '@relay/db';

/**
 * One durable reader of the change feed (REQ-235, D-335), such as the webhook deriver
 * (REQ-237). Its stored cursor is its name.
 */
export interface ChangeFeedConsumer<R> {
  readonly name: string;
  /**
   * Runs in the transaction that moves the cursor past `events`, so what it writes commits with
   * the move or not at all: every event is handled once, in feed order, across restarts and
   * crashes. Return a callback for logs or metrics that should wait for commit. A deadlock
   * retries the transaction (D-037).
   */
  handle(events: readonly RunEvent[], repos: R): Promise<void> | Promise<() => void>;
}

export interface ChangeFeedRelayOptions<R> {
  readonly uow: UnitOfWork<R>;
  /** Outside any transaction: retention and the lag read. */
  readonly events: RunEventRepository;
  readonly consumers: readonly ChangeFeedConsumer<R>[];
  /** Pause between passes when the feed is caught up. */
  readonly pollMs: number;
  /** Events per transaction, at most 1,000 (the read function's cap). */
  readonly batchSize: number;
  readonly retention: {
    /** Events older than this, that every cursor has passed, are deleted. */
    readonly olderThanSeconds: number;
    readonly everyMs: number;
    /** Rows per delete, at most 10,000; a sweep repeats while a delete comes back full. */
    readonly batch: number;
  };
  readonly log: {
    warn(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
  /**
   * Called after each consumer's pass, empty ones included: the events it handled, and the age
   * of the oldest event it hasn't, so a feed held back by a long transaction reads as growing lag.
   */
  readonly onPass?: (consumer: string, count: number, lagSeconds: number) => void;
}

export interface ChangeFeedRelay {
  /** Creates the named cursor at the head if missing, without consuming any events. */
  initializeCursor(name: string): Promise<void>;
  /**
   * One pass: each consumer takes batches until it is caught up or `maxBatches` is reached.
   * Returns the number of events handled. A consumer another process holds is skipped.
   */
  tick(maxBatches?: number): Promise<number>;
  /** One retention sweep; the number of events deleted. */
  sweep(): Promise<number>;
  /** Starts the poll and retention timers. */
  start(): void;
  /** Stops both and waits for a pass in flight. */
  stop(): Promise<void>;
}

/** A pass yields after this many batches, so one busy consumer can't starve the next. */
const MAX_BATCHES_PER_PASS = 20;
/** A sweep stops after this many full deletes and waits for the next one. */
const MAX_SWEEP_ROUNDS = 10;
/** After a failed pass, the pause grows to this. */
const MAX_BACKOFF_MS = 30_000;

export function createChangeFeedRelay<R extends { readonly runEvents: RunEventRepository }>(
  opts: ChangeFeedRelayOptions<R>,
): ChangeFeedRelay {
  /**
   * One transaction: lock the cursor, read a batch, hand it over, move the cursor. `ok: true`
   * tells the unit of work to commit; `at` is where the cursor stands after it, or null when
   * another process holds it.
   */
  async function batch(
    consumer: ChangeFeedConsumer<R>,
  ): Promise<{ count: number; at: RunEventPosition | null }> {
    const out = await opts.uow.transaction(async (repos) => {
      const at = await repos.runEvents.lockCursor(consumer.name);
      if (at === null) return { ok: true, count: 0, at };
      const events = await repos.runEvents.after(at, opts.batchSize);
      const last = events.at(-1);
      if (last === undefined) return { ok: true, count: 0, at };
      const afterCommit = await consumer.handle(events, repos);
      await repos.runEvents.saveCursor(consumer.name, last.position);
      return { ok: true, count: events.length, at: last.position, afterCommit };
    });
    out.afterCommit?.();
    return { count: out.count, at: out.at };
  }

  async function tick(maxBatches = MAX_BATCHES_PER_PASS): Promise<number> {
    let total = 0;
    let firstError: Error | undefined;
    for (const consumer of opts.consumers) {
      try {
        let handled = 0;
        let at: RunEventPosition | null = null;
        for (let i = 0; i < maxBatches; i++) {
          const step = await batch(consumer);
          at = step.at;
          handled += step.count;
          if (step.count < opts.batchSize) break;
        }
        total += handled;
        // Only the process holding the cursor reports, so two api processes don't fight.
        if (at !== null && opts.onPass !== undefined) {
          opts.onPass(consumer.name, handled, await opts.events.backlogSeconds(at));
        }
      } catch (err) {
        // The batch rolled back and its cursor didn't move: it is handled again next pass.
        opts.log.error({ err, consumer: consumer.name }, 'change feed batch failed');
        firstError ??= err instanceof Error ? err : new Error(String(err));
      }
    }
    if (firstError !== undefined) throw firstError;
    return total;
  }

  async function sweep(): Promise<number> {
    let deleted = 0;
    for (let i = 0; i < MAX_SWEEP_ROUNDS; i++) {
      const n = await opts.events.purge(opts.retention.olderThanSeconds, opts.retention.batch);
      deleted += n;
      if (n < opts.retention.batch) break;
    }
    return deleted;
  }

  let running = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  let polling: Promise<unknown> = Promise.resolve();
  let sweeping: Promise<unknown> = Promise.resolve();
  let backoffMs = 0;

  function schedulePoll(delayMs: number): void {
    if (!running) return;
    pollTimer = setTimeout(() => {
      const pass = tick().then(
        (n) => {
          backoffMs = 0;
          // Caught up: wait. Behind: go again at once.
          schedulePoll(n === 0 ? opts.pollMs : 0);
        },
        () => {
          backoffMs = Math.min(Math.max(backoffMs * 2, opts.pollMs), MAX_BACKOFF_MS);
          schedulePoll(backoffMs);
        },
      );
      polling = pass;
    }, delayMs);
  }

  function scheduleSweep(): void {
    if (!running) return;
    sweepTimer = setTimeout(() => {
      const pass = sweep().then(
        () => {
          scheduleSweep();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'run event retention sweep failed');
          scheduleSweep();
        },
      );
      sweeping = pass;
    }, opts.retention.everyMs);
  }

  return {
    async initializeCursor(name) {
      await opts.uow.transaction(async (repos) => {
        await repos.runEvents.lockCursor(name);
        return { ok: true };
      });
    },
    tick,
    sweep,
    start() {
      if (running) return;
      running = true;
      if (opts.consumers.length > 0) schedulePoll(0);
      scheduleSweep();
    },
    async stop() {
      running = false;
      clearTimeout(pollTimer);
      clearTimeout(sweepTimer);
      await Promise.all([polling, sweeping]);
    },
  };
}
