import { setTimeout as sleep } from 'node:timers/promises';
import {
  DatabaseFailureError,
  equalJitterMs,
  LeaseLostError,
  reclaimBackoffMs,
  type Lease,
  type RetryPolicy,
} from '@relay/engine';
import { withLogFields } from '../observability/log-context.js';
import type { Logger } from '../observability/logger.js';
import type { WorkerMetrics } from '../observability/metrics.js';
import type { ClaimedLease, LeaseService } from '../services/lease-service.js';
import { inLease, inWorkspace } from '../tenancy/worker-scope.js';
import { startHeartbeat } from './heartbeat.js';
import type { RunHandler } from '../services/run-handler.js';

export interface PollLoopSettings {
  readonly pollMs: number;
  readonly concurrency: number;
  readonly wakeJitterMs?: number;
  readonly claimBatch?: number;
  /** Longest wait between claims after repeated claim errors. */
  readonly maxBackoffMs?: number;
  /** The step retry policy; a poison release backs off with the same shape (SAD 9g). */
  readonly retry: RetryPolicy;
}

export interface PollLoopDeps {
  readonly leases: LeaseService;
  readonly runHandler: RunHandler;
  readonly logger: Logger;
  /** A number in [0, 1) for wake and poison-release jitter; injectable for tests. */
  readonly random?: () => number;
  readonly metrics?: Pick<WorkerMetrics, 'runnerError' | 'leaseLost' | 'leaseHandedBack'>;
}

export interface PollLoop {
  /** How many runs this worker holds right now. */
  active(): number;
  /**
   * A job may be claimable now (a NOTIFY, REQ-236): ends the current idle wait, or the next one
   * if a claim is in flight, since that claim may have looked before the job committed.
   */
  wake(): void;
  /**
   * Stops claiming and lets held runs finish for up to `drainMs` (REQ-066). At the deadline it
   * aborts the rest, which commit nothing and hand their lease back due now. Resolves once every
   * handler and release has settled. The default, 0, aborts at once: held runs still release.
   */
  stop(drainMs?: number): Promise<void>;
}

const DEFAULT_MAX_BACKOFF_MS = 5_000;
// Retries of the release after a database failure: 100 ms doubling to 2 s, until the lease ends.
const DB_RELEASE_FIRST_WAIT_MS = 100;
const DB_RELEASE_MAX_WAIT_MS = 2_000;
// jobs.last_error and runs.error stay readable, whatever the thrown message holds.
const MAX_ERROR_MESSAGE = 500;

/** The abort reason at the drain deadline: the run's lease is handed back, not lost. */
export class DrainDeadlineError extends Error {
  override readonly name = 'DrainDeadlineError';
  constructor() {
    super('drain deadline reached');
  }
}

function errorSummary(err: unknown): { type: string; message: string } {
  return err instanceof Error
    ? { type: err.name, message: err.message }
    : { type: typeof err, message: String(err) };
}

function lastErrorText(code: string, err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  // A NUL can't be stored in a text column (22021) and would roll the release back.
  return `${code}: ${text.replaceAll('\u0000', '')}`.slice(0, MAX_ERROR_MESSAGE);
}

/** The `jobs.last_error` text for an unexpected runner error. */
export function poisonMessage(err: unknown): string {
  return lastErrorText('internal_error', err);
}

/** Pulls due runs while it has a free slot; idle, it waits `pollMs` between claims. */
export function startPollLoop(settings: PollLoopSettings, deps: PollLoopDeps): PollLoop {
  const { leases, runHandler, logger } = deps;
  const random = deps.random ?? Math.random;
  const { wakeJitterMs = 0, claimBatch = 1 } = settings;
  const stopping = new AbortController();
  // A function, not a property read: the flag changes while the loop awaits.
  const isStopping = (): boolean => stopping.signal.aborted;
  const held = new Map<string, { controller: AbortController; done: Promise<void> }>();
  let wake = new AbortController();
  // Set by wake() between a claim and the idle after it, so that idle doesn't sleep.
  let woken = false;
  let claimErrors = 0;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;

  async function runOne(lease: Lease, controller: AbortController): Promise<void> {
    const log = logger.child({ run_id: lease.runId, lease_version: lease.leaseVersion });
    log.info({ reclaimed: lease.reclaimed }, 'run claimed');
    // The heartbeat and a fenced checkpoint can both see the same loss: count the run once.
    let lostCounted = false;
    const countLost = (): void => {
      if (lostCounted) return;
      lostCounted = true;
      deps.metrics?.leaseLost();
    };
    const heartbeat = startHeartbeat(lease, leases.settings.heartbeatMs, {
      beat: (l) => leases.heartbeat(l),
      onLost: (err) => {
        log.warn({ err }, 'lease lost');
        countLost();
        controller.abort(err);
      },
      log,
    });
    let poison: { readonly err: unknown } | null = null;
    let databaseFailure: { readonly err: unknown } | null = null;
    let lost = false;
    try {
      // Lines from code that only has the root logger (the pool, the unit of work) get run_id too.
      await withLogFields({ run_id: lease.runId }, () =>
        runHandler(lease, { signal: controller.signal, log, exclusive: heartbeat.exclusive }),
      );
    } catch (err) {
      if (err instanceof LeaseLostError) {
        lost = true;
        countLost();
        log.warn({ err }, 'lease lost');
      } else if (controller.signal.aborted) {
        // Stop or a lost lease aborted the run first; the error is that abort unwinding.
        log.warn({ err }, 'run handler ended after abort');
      } else if (err instanceof DatabaseFailureError) {
        // The outcome may be unknown, so the checkpoint is never repeated; not a poison run.
        log.error({ err }, 'checkpoint failed on a database error');
        databaseFailure = { err };
      } else {
        poison = { err };
        deps.metrics?.runnerError();
      }
    } finally {
      controller.abort();
      await heartbeat.stop();
    }
    // After the heartbeat stopped, so no beat races the release and reads as a lost lease.
    if (poison !== null) await releasePoisoned(lease, poison.err, log);
    else if (databaseFailure !== null) {
      await releaseAfterDatabaseFailure(lease, databaseFailure.err, log);
    }
    // The first abort's reason sticks, so this is true only if the drain cut the handler short.
    else if (controller.signal.reason instanceof DrainDeadlineError && !lost) {
      await releaseOnDrain(lease, log);
    }
  }

  /** SAD 13.1.4 step 4: due now, lease cleared, no reclaim counted; 0 rows means already gone. */
  async function releaseOnDrain(lease: Lease, log: Logger): Promise<void> {
    try {
      await leases.release(lease, 0);
      log.info('run released on drain');
    } catch (err) {
      // A final checkpoint committed as the deadline hit: nothing left to hand back.
      if (err instanceof LeaseLostError) return;
      log.warn({ err }, 'release on drain failed; the lease will lapse');
    }
  }

  /**
   * REQ-646, D-1003: hand the lease back in a new transaction so the next claim resumes the run
   * from what committed, instead of the run waiting out the lease. Retried while the database is
   * still down, for about one lease from the failure or until the worker stops; then it lapses.
   */
  async function releaseAfterDatabaseFailure(
    lease: Lease,
    err: unknown,
    log: Logger,
  ): Promise<void> {
    const deadline = Date.now() + leases.settings.leaseMs;
    const unit = random();
    for (let wait = DB_RELEASE_FIRST_WAIT_MS; ; wait = Math.min(wait * 2, DB_RELEASE_MAX_WAIT_MS)) {
      try {
        const released = await leases.releaseAfterDatabaseFailure(
          lease,
          lastErrorText('database_failure', err),
          (count) => equalJitterMs(reclaimBackoffMs(count, settings.retry), unit),
        );
        if (released === null) log.info('lease already gone after a database failure');
        else {
          deps.metrics?.leaseHandedBack();
          log.warn(
            { reclaim_count: released.reclaimCount, backoff_ms: released.delayMs },
            'run released after a database failure',
          );
        }
        return;
      } catch (releaseErr) {
        if (!(releaseErr instanceof DatabaseFailureError)) {
          // A bug in the release itself, not the outage: surface it like a poison run.
          deps.metrics?.runnerError();
          log.error(
            { err: releaseErr },
            'release after a database failure failed; the lease will lapse',
          );
          return;
        }
        if (isStopping() || Date.now() + wait > deadline) {
          log.warn(
            { release_err: errorSummary(releaseErr) },
            'release after a database failure gave up; the lease will lapse',
          );
          return;
        }
      }
      await sleep(wait, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  }

  /** The poison-run rule (SAD 9g, REQ-072): one error log, one fenced release with backoff. */
  async function releasePoisoned(lease: Lease, err: unknown, log: Logger): Promise<void> {
    const unit = random();
    try {
      const released = await leases.releasePoisoned(lease, poisonMessage(err), (count) =>
        equalJitterMs(reclaimBackoffMs(count, settings.retry), unit),
      );
      log.error(
        released === null
          ? { err, step_seq: null, released: false }
          : {
              err,
              step_seq: released.stepSeq,
              step_open: released.stepOpen,
              reclaim_count: released.reclaimCount,
              backoff_ms: released.delayMs,
              released: true,
            },
        'run handler failed',
      );
    } catch (releaseErr) {
      // Usually the lease lapses and the next claim counts a reclaim; a COMMIT that landed
      // despite the error already released it. pino serializes only `err`, so flatten this one.
      log.error(
        { err, release_err: errorSummary(releaseErr), step_seq: null, released: false },
        'run handler failed',
      );
    }
  }

  function track(lease: ClaimedLease): void {
    // Keyed by version too: this worker can reclaim its own lapsed run while the old handler
    // is still unwinding, and that handler's exit must not free the new claim's slot.
    const key = `${lease.runId}:${String(lease.leaseVersion)}`;
    const controller = new AbortController();
    // Every transaction under the lease, heartbeats and releases included, acts in the run's
    // workspace (REQ-714 part two), and its calls as its org (REQ-719); the timers runOne
    // starts carry the scope with them.
    const done = inLease(lease, () => runOne(lease, controller)).finally(() => {
      held.delete(key);
      wake.abort();
    });
    held.set(key, { controller, done });
  }

  async function idle(ms: number): Promise<void> {
    if (woken) {
      woken = false;
      return;
    }
    wake = new AbortController();
    await sleep(ms, undefined, { signal: AbortSignal.any([wake.signal, stopping.signal]) }).catch(
      (err: unknown) => {
        if (!(err instanceof Error && err.name === 'AbortError')) throw err;
      },
    );
  }

  const loop = (async () => {
    while (!isStopping()) {
      if (held.size >= settings.concurrency) {
        await idle(settings.pollMs);
        continue;
      }
      let claimed: readonly ClaimedLease[];
      woken = false;
      try {
        if (claimBatch > 1) {
          claimed = await leases.claimMany(Math.min(claimBatch, settings.concurrency - held.size));
        } else {
          const lease = await leases.claim();
          claimed = lease === null ? [] : [lease];
        }
        claimErrors = 0;
      } catch (err) {
        claimErrors += 1;
        const backoff = Math.min(
          settings.pollMs * 2 ** claimErrors,
          settings.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
        );
        logger.error({ err, backoff_ms: backoff }, 'claim failed');
        woken = false;
        await idle(backoff);
        continue;
      }
      if (isStopping() && claimed.length > 0) {
        // Claims that raced shutdown are returned before any handler starts.
        // Concurrently: one slow release mustn't let the others' leases expire into reclaims.
        await Promise.all(
          claimed.map((lease) =>
            inWorkspace(lease.workspaceId, () => leases.release(lease, 0)).catch((err: unknown) => {
              logger.warn({ err, run_id: lease.runId }, 'release on stop failed');
            }),
          ),
        );
        break;
      }
      if (claimed.length === 0) await idle(settings.pollMs);
      else for (const lease of claimed) track(lease);
    }
  })();

  function signalWake(): void {
    // A failing claim keeps its backoff: new jobs don't make the database answer sooner.
    if (claimErrors > 0) return;
    woken = true;
    wake.abort();
  }

  return {
    active: () => held.size,
    wake: () => {
      if (wakeJitterMs === 0) {
        signalWake();
        return;
      }
      if (isStopping() || claimErrors > 0 || wakeTimer !== undefined) return;
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        signalWake();
      }, random() * wakeJitterMs);
    },
    async stop(drainMs = 0) {
      stopping.abort();
      clearTimeout(wakeTimer);
      await loop;
      const settled = Promise.all([...held.values()].map((h) => h.done));
      const deadline = new AbortController();
      const timedOut = await Promise.race([
        settled.then(() => false),
        sleep(drainMs, true, { signal: deadline.signal }),
      ]);
      deadline.abort();
      if (timedOut) {
        logger.warn({ held: held.size, drain_ms: drainMs }, 'drain deadline reached');
        for (const h of held.values()) h.controller.abort(new DrainDeadlineError());
      }
      await Promise.all([...held.values()].map((h) => h.done));
    },
  };
}
