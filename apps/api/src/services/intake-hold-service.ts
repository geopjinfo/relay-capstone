import type { AuditRepository, IntakeHold, IntakeHoldRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** A hold as the controller shows it. */
export type HoldInfo = IntakeHold;

export interface IntakeHoldRepositories {
  readonly intakeHolds: IntakeHoldRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface IntakeHoldView {
  readonly hold: IntakeHold | null;
  /** Live held runs, counted no further than the cap. */
  readonly runsHeld: number;
}

export interface PlacedHold {
  readonly hold: IntakeHold;
  /** Ready runs this call parked; a repeated PUT parks only runs queued since. */
  readonly runsHeld: number;
}

export interface IntakeHoldService {
  get(workflowId: string): Promise<Result<IntakeHoldView>>;
  place(
    workflowId: string,
    reason: string | null,
    source: AuditSource,
    log: Logger,
  ): Promise<Result<PlacedHold>>;
  release(workflowId: string, source: AuditSource, log: Logger): Promise<Result<number>>;
}

/** Runs one release transaction lets go of (D-1760 C3); each batch commits on its own. */
export const RELEASE_BATCH = 1_000;

interface Batch {
  readonly released: number;
  /** The batch selected something, so there may be more. */
  readonly more: boolean;
}

const noWorkflow = (id: string) => fail('not_found', `Workflow ${id} not found`);

/** Who placed the hold, as stored: the user's or key's id, else the kind of caller. */
const holderOf = (source: AuditSource): string => source.actorId ?? source.actorType;

/**
 * Intake hold (REQ-385, D-1699). Placing and releasing both start with FOR UPDATE on the
 * workflow row, which waits out every enqueue in progress (each holds KEY SHARE on it from its
 * gate to its commit) and keeps new ones out until the change commits. So a run is either
 * queued before the hold and parked by it, or gated after it and inserted parked.
 */
export function createIntakeHoldService(deps: {
  readonly uow: UnitOfWork<IntakeHoldRepositories>;
  /** RELAY_MAX_HELD_RUNS: the GET count stops here, as the trigger gate's does. */
  readonly maxHeldRuns: number;
  readonly batch?: number;
}): IntakeHoldService {
  const batch = deps.batch ?? RELEASE_BATCH;

  return {
    async get(workflowId) {
      return deps.uow.transaction(async (repos): Promise<Result<IntakeHoldView>> => {
        const state = await repos.intakeHolds.admission(workflowId, null);
        if (!state.found) return noWorkflow(workflowId);
        const hold = state.held ? await repos.intakeHolds.get(workflowId) : null;
        // Counted with or without a hold: a crashed release leaves held runs and no hold (C2).
        const runsHeld = await repos.intakeHolds.countHeld(workflowId, deps.maxHeldRuns);
        return ok({ hold, runsHeld });
      });
    },

    async place(workflowId, reason, source, log) {
      const placed = await deps.uow.transaction(async (repos): Promise<Result<PlacedHold>> => {
        if (!(await repos.intakeHolds.lockWorkflow(workflowId))) return noWorkflow(workflowId);
        const hold = await repos.intakeHolds.place(workflowId, holderOf(source), reason);
        const runsHeld = await repos.intakeHolds.holdReady(workflowId);
        await recordAudit(repos.audit, source, {
          area: 'workflows',
          action: 'intake_held',
          targetType: 'workflow',
          targetId: workflowId,
          // The hold in force: a repeated PUT keeps the first hold's reason.
          summary: {
            runs_held: runsHeld,
            ...(hold.reason === null ? {} : { reason: hold.reason }),
          },
        });
        return ok({ hold, runsHeld });
      });
      if (placed.ok) {
        log.info({ workflow_id: workflowId, runs_held: placed.value.runsHeld }, 'intake held');
      }
      return placed;
    },

    async release(workflowId, source, log) {
      // The first batch commits with the hold's removal and its audit row, so a crash after it
      // leaves no hold but some held runs; the next DELETE releases those (C2).
      const first = await deps.uow.transaction(async (repos): Promise<Result<Batch>> => {
        if (!(await repos.intakeHolds.lockWorkflow(workflowId))) return noWorkflow(workflowId);
        const removed = await repos.intakeHolds.remove(workflowId);
        const released = await repos.intakeHolds.releaseBatch(workflowId, batch);
        if (!removed && released.selected === 0) {
          return fail('not_found', `Workflow ${workflowId} has no intake hold`);
        }
        await recordAudit(repos.audit, source, {
          area: 'workflows',
          action: 'intake_released',
          targetType: 'workflow',
          targetId: workflowId,
          summary: { hold_removed: removed },
        });
        return ok({ released: released.released, more: released.selected > 0 });
      });
      if (!first.ok) return first;
      let total = first.value.released;
      let more = first.value.more;
      while (more) {
        // Stops only when a batch selects nothing (C3), or a new hold was placed meanwhile.
        const next = await deps.uow.transaction(async (repos) => {
          if (!(await repos.intakeHolds.lockWorkflow(workflowId))) return { ok: true, n: null };
          if ((await repos.intakeHolds.get(workflowId)) !== null) return { ok: true, n: null };
          const released = await repos.intakeHolds.releaseBatch(workflowId, batch);
          return { ok: true, n: released.selected === 0 ? null : released.released };
        });
        if (next.n === null) more = false;
        else total += next.n;
      }
      log.info({ workflow_id: workflowId, runs_released: total }, 'intake released');
      return ok(total);
    },
  };
}
