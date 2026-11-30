import { randomUUID } from 'node:crypto';
import type {
  BulkAction,
  BulkActionKind,
  BulkActionRepository,
  ClaimedBulkItem,
  RunListFilter,
  RunStatus,
  UnitOfWork,
} from '@relay/db';
import {
  BulkFilter as BulkFilterSchema,
  type ApiErrorCode,
  type BulkFilter as BulkFilterBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { ApiMetrics } from '../observability/metrics.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import type { CancelRepositories, CancelService } from './cancel-service.js';
import { fail, ok, type Result } from './result.js';
import { timeOrder } from './run-service.js';
import type { TriggerRepositories, TriggerService } from './trigger-service.js';

/** A bulk action as controllers see it, its filter in contract terms; they never import db. */
export interface BulkActionView extends Omit<BulkAction, 'filter'> {
  readonly filter: BulkFilterBody;
}

/** The stored filter was parsed on the way in, so it parses again; one that doesn't is a bug. */
function toView(a: BulkAction): BulkActionView {
  return { ...a, filter: BulkFilterSchema.parse(a.filter) };
}

/** The REQ-225 list filter a bulk action matches runs with. */
export type BulkFilter = RunListFilter & { readonly workflowId?: string };

/** `POST /bulk-actions/cancel` or `/rerun` (REQ-232); the route has required `confirm: true`. */
export interface BulkRequest {
  readonly action: BulkActionKind;
  readonly filter: BulkFilter;
  /** The filter as the request named it, stored and audited as sent. */
  readonly filterJson: Readonly<Record<string, unknown>>;
  /** Re-run only. */
  readonly version: 'original' | 'current' | null;
  /** When set, the request is refused unless the filter matches exactly this many runs. */
  readonly expectedCount?: number;
}

export interface CreatedBulkAction {
  readonly id: string;
  readonly total: number;
  readonly status: BulkAction['status'];
}

export interface BulkActionService {
  create(req: BulkRequest, log: Logger, source: AuditSource): Promise<Result<CreatedBulkAction>>;
  get(id: string): Promise<Result<BulkActionView>>;
  stop(id: string, log: Logger, source: AuditSource): Promise<Result<BulkActionView>>;
}

/** Runs each action can act on: a cancel takes live runs, a re-run finished ones. */
export const BULK_ELIGIBLE: Readonly<Record<BulkActionKind, readonly RunStatus[]>> = {
  cancel: ['queued', 'running', 'waiting_approval'],
  rerun: ['succeeded', 'failed', 'cancelled'],
};

const newBulkId = (): string => `bulk_${randomUUID()}`;

type BulkServiceRepos = { readonly bulkActions: BulkActionRepository } & Pick<
  CancelRepositories,
  'audit'
>;

export function createBulkActionService(deps: {
  readonly uow: UnitOfWork<BulkServiceRepos>;
  /** More matches than this and the request is refused (`RELAY_BULK_MAX_RUNS`). */
  readonly maxRuns: number;
}): BulkActionService {
  return {
    async create(req, log, source) {
      const f = req.filter;
      // A filter is what makes it a bulk action rather than "every run": one must be given.
      if (Object.values(f).every((v) => v === undefined)) {
        return fail('invalid_request', 'A bulk action needs at least one filter');
      }
      if (
        f.createdFrom !== undefined &&
        f.createdTo !== undefined &&
        timeOrder(f.createdFrom) >= timeOrder(f.createdTo)
      ) {
        return fail('invalid_request', 'createdFrom must be before createdTo');
      }
      const id = newBulkId();
      return deps.uow.transaction(async (repos): Promise<Result<CreatedBulkAction>> => {
        const out = await repos.bulkActions.create({
          id,
          action: req.action,
          filter: f,
          filterJson: req.filterJson,
          version: req.version,
          eligible: BULK_ELIGIBLE[req.action],
          maxRuns: deps.maxRuns,
          source,
        });
        if (out.kind === 'active') {
          return fail(
            'bulk_action_active',
            'Another bulk action is still running in this workspace; wait for it or stop it',
          );
        }
        if (out.kind === 'too_many') {
          return fail(
            'range_too_large',
            `The filter matches more than ${String(deps.maxRuns)} runs; narrow it`,
          );
        }
        // Checked after the freeze, in the same transaction, so what is confirmed is what runs.
        if (req.expectedCount !== undefined && req.expectedCount !== out.total) {
          return fail(
            'bulk_count_changed',
            `The filter now matches ${String(out.total)} runs, not ${String(req.expectedCount)}; review it again`,
          );
        }
        // The parent row of REQ-215; each run gets its own row, naming this id, as it is worked.
        await recordAudit(repos.audit, source, {
          area: 'runs',
          action: req.action === 'cancel' ? 'bulk_cancel' : 'bulk_rerun',
          targetType: 'bulk_action',
          targetId: id,
          summary: {
            filter: req.filterJson,
            total: out.total,
            ...(req.version === null ? {} : { version: req.version }),
          },
        });
        log.info({ bulk_action_id: id, action: req.action, total: out.total }, 'bulk action');
        return ok({ id, total: out.total, status: out.total === 0 ? 'done' : 'queued' });
      });
    },

    get: (id) =>
      deps.uow.transaction(async (repos) => {
        const action = await repos.bulkActions.get(id);
        return action === null
          ? fail('not_found', `Bulk action ${id} not found`)
          : ok(toView(action));
      }),

    stop: (id, log, source) =>
      deps.uow.transaction(async (repos): Promise<Result<BulkActionView>> => {
        const res = await repos.bulkActions.stop(id);
        if (res === null) return fail('not_found', `Bulk action ${id} not found`);
        if (res.stopped) {
          await recordAudit(repos.audit, source, {
            area: 'runs',
            action: 'bulk_stopped',
            targetType: 'bulk_action',
            targetId: id,
            summary: {},
          });
          log.info({ bulk_action_id: id }, 'bulk action stopped');
        }
        const action = await repos.bulkActions.get(id);
        if (action === null) return fail('not_found', `Bulk action ${id} not found`);
        return ok(toView(action));
      }),
  };
}

/** Everything one item's transaction touches: the item, and the cancel or re-run it does. */
export type BulkProcessorRepos = {
  readonly bulkActions: BulkActionRepository;
} & CancelRepositories &
  TriggerRepositories;

export interface BulkProcessorOptions {
  readonly uow: UnitOfWork<BulkProcessorRepos>;
  readonly cancel: Pick<CancelService, 'cancelIn'>;
  readonly triggers: Pick<TriggerService, 'rerunIn'>;
  /** Runs worked per tick at most: the rate cap (`RELAY_BULK_RATE_PER_SECOND` with a 1 s tick). */
  readonly perTick: number;
  readonly everyMs: number;
  readonly log: Logger;
  readonly metrics?: Pick<ApiMetrics, 'bulkItem' | 'runCancelled'>;
}

export interface BulkProcessor {
  /** One tick: works up to `perTick` items, then marks drained actions done; items worked. */
  tick(): Promise<number>;
  start(): void;
  /** Stops the timer and waits for a tick in flight. */
  stop(): Promise<void>;
}

/** A run that has nothing to do any more is skipped, not failed. */
const SKIP: ReadonlySet<ApiErrorCode> = new Set([
  'run_already_terminal',
  'run_not_finished',
  'not_found',
]);
/** Worth another try: a publish in between, or the database's trouble (D-094). */
const TRANSIENT: ReadonlySet<ApiErrorCode> = new Set([
  'workflow_changed',
  'database_busy',
  'database_unavailable',
]);
/** Tries per item before a transient failure is recorded as `failed`. */
export const BULK_MAX_ATTEMPTS = 3;

/**
 * Works bulk actions in the background (REQ-232, D-327). Each run is one transaction: lock the
 * next item with SKIP LOCKED, cancel or re-run its run through the same code as the single-run
 * route, record the outcome. A refused run is recorded in a second, short transaction, since the
 * first rolled back. Several api processes can work at once; each holds to its own cap.
 */
export function createBulkProcessor(opts: BulkProcessorOptions): BulkProcessor {
  type Worked = { readonly item: ClaimedBulkItem; readonly ended: boolean } | null;

  async function settle(
    item: ClaimedBulkItem,
    code: ApiErrorCode,
    transient: boolean,
  ): Promise<'skipped' | 'failed' | 'retry'> {
    const res = await opts.uow.transaction(async (repos) => {
      if (transient) {
        const attempts = await repos.bulkActions.bumpAttempts(item.bulkActionId, item.runId);
        if (attempts < BULK_MAX_ATTEMPTS) return ok('retry' as const);
        await repos.bulkActions.finishItem(item.bulkActionId, item.runId, {
          outcome: 'failed',
          code,
        });
        return ok('failed' as const);
      }
      const outcome = SKIP.has(code) ? ('skipped' as const) : ('failed' as const);
      await repos.bulkActions.finishItem(item.bulkActionId, item.runId, { outcome, code });
      return ok(outcome);
    });
    if (!res.ok) throw new Error(`bulk item settle failed: ${res.error.code}`);
    return res.value;
  }

  /** Works one item; false when there was none. */
  async function workOne(): Promise<boolean> {
    const held: { item?: ClaimedBulkItem } = {};
    let res: Result<Worked>;
    try {
      res = await opts.uow.transaction(async (repos): Promise<Result<Worked>> => {
        const item = await repos.bulkActions.claimNext();
        if (item === null) return ok(null);
        held.item = item;
        const source: AuditSource = item.source;
        if (item.action === 'cancel') {
          const r = await opts.cancel.cancelIn(repos, item.runId, opts.log, source, {
            bulkActionId: item.bulkActionId,
          });
          if (!r.ok) return r;
          await repos.bulkActions.finishItem(item.bulkActionId, item.runId, { outcome: 'done' });
          return ok({ item, ended: r.value.kind === 'ended' });
        }
        const r = await opts.triggers.rerunIn(
          repos,
          item.runId,
          { version: item.version ?? 'original', bulkActionId: item.bulkActionId },
          opts.log,
          source,
        );
        if (!r.ok) return r;
        await repos.bulkActions.finishItem(item.bulkActionId, item.runId, {
          outcome: 'done',
          newRunId: r.value.runId,
        });
        return ok({ item, ended: false });
      });
    } catch (err: unknown) {
      const item = held.item;
      if (item === undefined) throw err;
      // One run's trouble must not stop the action: count it, and give up after a few.
      opts.log.warn(
        { err, bulk_action_id: item.bulkActionId, run_id: item.runId },
        'bulk item threw',
      );
      const outcome = await settle(item, 'internal_error', true);
      opts.metrics?.bulkItem(item.action, outcome);
      return true;
    }
    if (res.ok) {
      if (res.value === null) return false;
      const { item, ended } = res.value;
      opts.metrics?.bulkItem(item.action, 'done');
      if (ended) opts.metrics?.runCancelled('cancel');
      return true;
    }
    const item = held.item;
    // Only a claimed item's work can fail; the claim itself throws.
    if (item === undefined) throw new Error(`bulk claim failed: ${res.error.code}`);
    const outcome = await settle(item, res.error.code, TRANSIENT.has(res.error.code));
    opts.log.info(
      {
        bulk_action_id: item.bulkActionId,
        run_id: item.runId,
        code: res.error.code,
        outcome,
      },
      'bulk item not done',
    );
    opts.metrics?.bulkItem(item.action, outcome);
    return true;
  }

  async function tick(): Promise<number> {
    let worked = 0;
    while (worked < opts.perTick && (await workOne())) worked += 1;
    await opts.uow.transaction(async (repos) => {
      const n = await repos.bulkActions.finishDrained();
      if (n > 0) opts.log.info({ count: n }, 'bulk actions finished');
      return ok(n);
    });
    return worked;
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> = Promise.resolve();

  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = tick().then(
        () => {
          schedule();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'bulk tick failed');
          schedule();
        },
      );
    }, opts.everyMs);
  }

  return {
    tick,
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
