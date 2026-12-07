import type { ApprovalPolicyRepository, DueExpiry, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ApprovalService } from './approval-service.js';

/** The sweep's own audit source: no person and no request decided these gates. */
export const EXPIRY_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'system',
  requestId: null,
  traceId: null,
};

export interface ApprovalExpirySweeperOptions {
  readonly uow: UnitOfWork<{
    readonly policies: Pick<ApprovalPolicyRepository, 'dueExpiries'>;
  }>;
  /** The decision path, so an expiry ends a run exactly as a reject would (D-1284). */
  readonly approvals: Pick<ApprovalService, 'expire'>;
  readonly everyMs: number;
  /** Gates per round; a full round goes again at once, up to MAX_ROUNDS. */
  readonly batch: number;
  readonly log: Logger;
}

export interface ApprovalExpirySweeper {
  /** One pass: the gates it expired. */
  sweep(): Promise<number>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

const MAX_ROUNDS = 10;

/**
 * Rejects pending gates past their policy's wait (REQ-287 part three), one transaction per gate
 * through the approval service, which rechecks the wait under the job lock. Several apis may
 * sweep at once: the loser of a race finds the gate decided and skips it.
 */
export function createApprovalExpirySweeper(
  opts: ApprovalExpirySweeperOptions,
): ApprovalExpirySweeper {
  let resumeAt: DueExpiry | undefined;

  async function expireOne(approvalId: string): Promise<boolean> {
    try {
      const res = await opts.approvals.expire(approvalId, opts.log, EXPIRY_SOURCE);
      if (res.ok) return true;
      // Decided, cancelled or deleted between the scan and the lock: nothing left to expire.
      opts.log.debug({ approval_id: approvalId, code: res.error.code }, 'approval expiry skipped');
      return false;
    } catch (err: unknown) {
      // One gate's failure must not stop the others; the next pass finds it again.
      opts.log.warn({ err, approval_id: approvalId }, 'approval expiry failed');
      return false;
    }
  }

  async function sweep(): Promise<number> {
    let total = 0;
    // Pages past the last gate seen, so a gate that keeps failing can't hide newer ones.
    for (let i = 0; i < MAX_ROUNDS; i += 1) {
      const after = resumeAt;
      const due = await opts.uow.transaction(async ({ policies }) => ({
        ok: true,
        value: await policies.dueExpiries(opts.batch, after),
      }));
      for (const gate of due.value) if (await expireOne(gate.approvalId)) total += 1;
      if (due.value.length < opts.batch) {
        resumeAt = undefined;
        break;
      }
      resumeAt = due.value.at(-1);
    }
    return total;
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
          opts.log.warn({ err }, 'approval expiry sweep failed');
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
