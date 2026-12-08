import type { AuditRepository, DemoRepository, PurgeRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import type { CancelService } from './cancel-service.js';

/** No person and no request asked for these cancels and erasures. */
export const DEMO_SWEEP_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'system',
  requestId: null,
  traceId: null,
};

const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

export interface DemoSweepOptions {
  /** The api's own unit of work: reads the trial's tables and appends the audit row. */
  readonly apiUow: UnitOfWork<{
    readonly demo: Pick<DemoRepository, 'expiredRuns' | 'dropExpired'>;
    readonly audit: Pick<AuditRepository, 'append'>;
  }>;
  /** The purge role's unit of work (REQ-218): the only one that may delete runs. */
  readonly purgeUow: UnitOfWork<{ readonly purge: Pick<PurgeRepository, 'eraseRuns'> }>;
  /** The run cancel path, so a sweep ends a run as a person's cancel would. */
  readonly cancel: Pick<CancelService, 'cancel'>;
  readonly workspaceId: string;
  /** Runs read per pass. */
  readonly batch: number;
  readonly everyMs: number;
  readonly log: Logger;
}

export interface DemoSweepPass {
  readonly cancelled: number;
  readonly erased: number;
  readonly visitors: number;
}

export interface DemoSweep {
  sweep(): Promise<DemoSweepPass>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

/**
 * The hosted trial's reset (REQ-486 part three, D-1457): once a visitor expires, its live runs
 * are cancelled, its finished runs erased, and the visitor deleted when none are left. A run a
 * worker still holds ends at its next checkpoint, so a later pass erases it. Several apis may
 * sweep at once: the cancel path and the purge locks skip what another holds.
 */
export function createDemoSweep(opts: DemoSweepOptions): DemoSweep {
  async function cancelOne(runId: string): Promise<boolean> {
    try {
      const res = await opts.cancel.cancel(runId, opts.log, DEMO_SWEEP_SOURCE);
      // A held run is only flagged; it ends at its worker's next checkpoint and a later pass erases it.
      if (res.ok) return res.value.kind === 'ended';
      if (res.error.code === 'run_already_terminal' || res.error.code === 'not_found') return false;
      opts.log.warn({ run_id: runId, code: res.error.code }, 'demo sweep cancel refused');
      return false;
    } catch (err: unknown) {
      // One run's failure must not stop the others; the next pass finds it again.
      opts.log.warn({ err, run_id: runId }, 'demo sweep cancel failed');
      return false;
    }
  }

  async function sweep(): Promise<DemoSweepPass> {
    const found = await opts.apiUow.transaction(async ({ demo }) => ({
      ok: true,
      runs: await demo.expiredRuns(opts.batch),
    }));
    let cancelled = 0;
    for (const r of found.runs) {
      // Asked once is enough: asking again would only add another audit row.
      if (FINISHED.has(r.status) || r.cancelRequested) continue;
      if (await cancelOne(r.runId)) cancelled += 1;
    }
    const finished = found.runs.filter((r) => FINISHED.has(r.status)).map((r) => r.runId);
    const erased =
      finished.length === 0
        ? []
        : (
            await opts.purgeUow.transaction(async ({ purge }) => ({
              ok: true,
              ids: await purge.eraseRuns(finished),
            }))
          ).ids;
    // After the erase commits: the purge role can't write the audit table, as with retention.
    const done = await opts.apiUow.transaction(async ({ demo, audit }) => {
      const visitors = await demo.dropExpired(opts.batch);
      if (cancelled + erased.length + visitors > 0) {
        await recordAudit(audit, DEMO_SWEEP_SOURCE, {
          area: 'data',
          action: 'demo_sweep',
          targetType: 'workspace',
          targetId: opts.workspaceId,
          summary: { cancelled, erased: erased.length, visitors },
        });
      }
      return { ok: true, visitors };
    });
    const pass = { cancelled, erased: erased.length, visitors: done.visitors };
    if (cancelled + erased.length + done.visitors > 0) opts.log.info(pass, 'demo trial swept');
    return pass;
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = sweep().then(
        () => {
          schedule();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'demo sweep failed');
          schedule();
        },
      );
    }, opts.everyMs);
  }

  return {
    sweep,
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
