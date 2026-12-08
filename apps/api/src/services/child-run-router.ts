import type {
  ChildRunRepository,
  EndedChild,
  JobRepository,
  PendingChildCall,
  RunRepository,
  UnitOfWork,
  WaitpointRepository,
} from '@relay/db';
import { CALLED_WORKFLOW_ID, MAX_CALL_DEPTH, type WorkflowDefinition } from '@relay/engine';
import { CHILD_RUN_SOURCE } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { CancelService } from './cancel-service.js';
import type { ChildTriggerRepositories, TriggerService } from './trigger-service.js';

/** A child's output past this many bytes of JSON reaches the parent as null, marked truncated. */
export const CHILD_OUTPUT_MAX_BYTES = 64 * 1024;

export type ChildRouterRepositories = ChildTriggerRepositories & {
  readonly childRuns: ChildRunRepository;
  readonly waitpoints: Pick<WaitpointRepository, 'receiveChildResult' | 'lockWaitingChild'>;
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'makeDueNow'>;
  readonly runs: Pick<RunRepository, 'load'>;
};

/** What one pass did, for logs and tests. */
export interface ChildRouterPass {
  readonly started: number;
  readonly delivered: number;
  readonly cancelled: number;
}

export interface ChildRunRouterOptions {
  readonly uow: UnitOfWork<ChildRouterRepositories>;
  readonly triggers: Pick<TriggerService, 'childIn'>;
  readonly cancel: Pick<CancelService, 'cancel'>;
  readonly everyMs: number;
  /** Items per scan; a full scan goes again next pass. */
  readonly batch: number;
  readonly log: Logger;
}

export interface ChildRunRouter {
  pass(): Promise<ChildRouterPass>;
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
}

interface ChildError {
  readonly code: string;
  readonly message: string;
}

/** What the parent's step reads (engine `ChildRunResult`). */
interface ChildResult {
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'refused';
  readonly run_id: string | null;
  readonly output: unknown;
  readonly output_truncated?: true;
  readonly error: ChildError | null;
}

/** Refusals a later pass can fix: a full queue, or a publish between the read and the insert. */
const DEFERRED = new Set(['queue_full', 'workflow_changed']);

/**
 * The request the worker wrote, trusted only as far as the parent's own snapshot backs it: the
 * node at the waitpoint must be a call_workflow step naming the same, never templated, target.
 */
function requestOf(
  raw: unknown,
  snapshot: WorkflowDefinition,
  nodeId: string,
): { workflowId: string; input: Record<string, unknown> } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const workflowId: unknown = Reflect.get(raw, 'workflow_id');
  const input: unknown = Reflect.get(raw, 'input');
  if (typeof workflowId !== 'string' || !CALLED_WORKFLOW_ID.test(workflowId)) return null;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const node = snapshot.nodes.find((n) => n.id === nodeId);
  if (node?.type !== 'call_workflow' || node.params?.['workflow_id'] !== workflowId) return null;
  return { workflowId, input: { ...input } };
}

type StartOutcome =
  | { readonly kind: 'gone' }
  | { readonly kind: 'deferred'; readonly code: string }
  | { readonly kind: 'refused'; readonly error: ChildError }
  | { readonly kind: 'started'; readonly childRunId: string; readonly replayed: boolean };

function errorOf(raw: unknown, status: EndedChild['status']): ChildError {
  if (typeof raw === 'object' && raw !== null) {
    const code: unknown = Reflect.get(raw, 'code');
    const message: unknown = Reflect.get(raw, 'message');
    if (typeof code === 'string' && typeof message === 'string') return { code, message };
  }
  return { code: `child_${status}`, message: `the child run ended ${status}` };
}

/**
 * REQ-285 part two, D-1652: starts the child of each parked call_workflow step, delivers each
 * child's end to its parent, and cancels children their parent no longer waits for. Polls,
 * so a parent's timeout or a failure edge past the step cancels the child as surely as the
 * parent's end does. Each item is its own transaction: a start or a delivery locks the parent's
 * job row then its waitpoint (a start then inserts the child), and a cancel locks the child's
 * job row. Several apis may route at once: the waitpoint lock, the unique child key and the
 * delivery's update from `pending` make the loser a no-op.
 */
export function createChildRunRouter(opts: ChildRunRouterOptions): ChildRunRouter {
  const { uow, log } = opts;

  async function deliver(
    parentRunId: string,
    stepSeq: number,
    result: ChildResult,
  ): Promise<boolean> {
    const res = await uow.transaction(async (repos) => {
      await repos.jobs.lockForUpdate(parentRunId);
      // Null when the wait timed out, the parent ended, or another router delivered first.
      const received = await repos.waitpoints.receiveChildResult(parentRunId, stepSeq, result);
      if (received === null) return { ok: true as const, value: false };
      await repos.jobs.makeDueNow(parentRunId);
      return { ok: true as const, value: true };
    });
    return res.value;
  }

  /**
   * One transaction, locks in the usual order: the parent's job row, then its waitpoint (still
   * waiting, or nothing happens), then the child's insert. So no two routers start a child for
   * one step, and none starts after the parent stopped waiting. A refusal is delivered under the
   * same locks.
   */
  async function startOne(call: PendingChildCall): Promise<boolean> {
    const fields = { run_id: call.parentRunId, step_seq: call.stepSeq };
    const outcome = await uow.transaction(
      async (repos): Promise<{ ok: true; value: StartOutcome }> => {
        const done = (value: StartOutcome) => ({ ok: true as const, value });
        await repos.jobs.lockForUpdate(call.parentRunId);
        const waiting = await repos.waitpoints.lockWaitingChild(call.parentRunId, call.stepSeq);
        if (waiting === null) return done({ kind: 'gone' });
        const refuse = async (error: ChildError) => {
          const result: ChildResult = { status: 'refused', run_id: null, output: null, error };
          // Null when the parent stopped running under the locks: nothing is owed then.
          const received = await repos.waitpoints.receiveChildResult(
            call.parentRunId,
            call.stepSeq,
            result,
          );
          if (received === null) return done({ kind: 'gone' });
          await repos.jobs.makeDueNow(call.parentRunId);
          return done({ kind: 'refused', error });
        };
        const parent = await repos.runs.load(call.parentRunId);
        if (parent === null) return done({ kind: 'gone' });
        const request = requestOf(waiting.request, parent.snapshot, waiting.nodeId);
        if (request === null) {
          return refuse({
            code: 'invalid_request',
            message: "the step's request doesn't match its node in the run's snapshot",
          });
        }
        const depth = call.parentDepth + 1;
        if (depth > MAX_CALL_DEPTH) {
          return refuse({
            code: 'call_depth_exceeded',
            message: `calls nest at most ${String(MAX_CALL_DEPTH)} deep`,
          });
        }
        const res = await opts.triggers.childIn(
          repos,
          { parentRunId: call.parentRunId, stepSeq: call.stepSeq, ...request, depth },
          log,
        );
        if (res.ok) {
          return done({
            kind: 'started',
            childRunId: res.value.runId,
            replayed: res.value.replayed === true,
          });
        }
        // Nothing was inserted on a refusal, so the waitpoint can take its result here.
        if (DEFERRED.has(res.error.code)) return done({ kind: 'deferred', code: res.error.code });
        return refuse({ code: res.error.code, message: res.error.message });
      },
    );
    const value = outcome.value;
    switch (value.kind) {
      case 'started':
        if (!value.replayed)
          log.info({ ...fields, child_run_id: value.childRunId }, 'child run started');
        return !value.replayed;
      case 'refused':
        log.info({ ...fields, code: value.error.code }, 'child run refused');
        return false;
      case 'deferred':
        log.info({ ...fields, code: value.code }, 'child run deferred');
        return false;
      case 'gone':
        return false;
    }
  }

  async function resultOf(child: EndedChild): Promise<ChildResult> {
    const error = child.status === 'succeeded' ? null : errorOf(child.error, child.status);
    if (child.status !== 'succeeded') {
      return { status: child.status, run_id: child.childRunId, output: null, error };
    }
    const read = await uow.transaction(async (repos) => ({
      ok: true as const,
      value: await repos.childRuns.lastOutput(child.childRunId),
    }));
    const output = read.value;
    if (Buffer.byteLength(JSON.stringify(output ?? null)) > CHILD_OUTPUT_MAX_BYTES) {
      return {
        status: 'succeeded',
        run_id: child.childRunId,
        output: null,
        output_truncated: true,
        error: null,
      };
    }
    return { status: 'succeeded', run_id: child.childRunId, output, error: null };
  }

  async function cancelOne(childRunId: string): Promise<boolean> {
    const res = await opts.cancel.cancel(childRunId, log, CHILD_RUN_SOURCE);
    // Already ended between the read and the lock: nothing to do.
    if (!res.ok) return false;
    log.info({ run_id: childRunId }, 'child run cancelled: its parent no longer waits');
    return true;
  }

  /** One item's failure must not stop the others; the next pass finds it again. */
  async function each<T>(items: readonly T[], fn: (item: T) => Promise<boolean>): Promise<number> {
    let n = 0;
    for (const item of items) {
      try {
        if (await fn(item)) n += 1;
      } catch (err: unknown) {
        // A bug or a lost connection: loud, and the next pass tries the item again.
        log.error({ err }, 'child run routing failed');
      }
    }
    return n;
  }

  async function pass(): Promise<ChildRouterPass> {
    const read = await uow.transaction(async (repos) => ({
      ok: true as const,
      value: {
        calls: await repos.childRuns.pendingCalls(opts.batch),
        ended: await repos.childRuns.endedChildren(opts.batch),
        orphans: await repos.childRuns.orphanedChildren(opts.batch),
      },
    }));
    const { calls, ended, orphans } = read.value;
    const started = await each(calls, startOne);
    const delivered = await each(ended, async (child) =>
      deliver(child.parentRunId, child.stepSeq, await resultOf(child)),
    );
    const cancelled = await each(orphans, cancelOne);
    return { started, delivered, cancelled };
  }

  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<unknown> | undefined;
  let stopped = false;

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = pass()
        .catch((err: unknown) => {
          log.warn({ err }, 'child run router pass failed');
        })
        .finally(() => {
          inFlight = undefined;
          schedule();
        });
    }, opts.everyMs);
    timer.unref();
  }

  return {
    pass,
    start() {
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
  };
}
