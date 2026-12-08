import type {
  ChildRunRepository,
  EndedChild,
  JobRepository,
  PendingChildCall,
  UnitOfWork,
  WaitpointRepository,
} from '@relay/db';
import { MAX_CALL_DEPTH } from '@relay/engine';
import { CHILD_RUN_SOURCE } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { CancelService } from './cancel-service.js';
import type { ChildTriggerRepositories, TriggerService } from './trigger-service.js';

/** A child's output past this many bytes of JSON reaches the parent as null, marked truncated. */
export const CHILD_OUTPUT_MAX_BYTES = 64 * 1024;

export type ChildRouterRepositories = ChildTriggerRepositories & {
  readonly childRuns: ChildRunRepository;
  readonly waitpoints: Pick<WaitpointRepository, 'receiveChildResult'>;
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'makeDueNow'>;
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

/** The refusals the next pass can't fix; anything else is tried again. */
const REFUSED = new Set([
  'not_found',
  'workflow_not_published',
  'invalid_request',
  'input_invalid',
]);

function requestOf(raw: unknown): { workflowId: string; input: Record<string, unknown> } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const workflowId: unknown = Reflect.get(raw, 'workflow_id');
  const input: unknown = Reflect.get(raw, 'input');
  if (typeof workflowId !== 'string') return null;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  return { workflowId, input: { ...input } };
}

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
 * parent's end does. Each item is its own transaction and locks one run's job row: the child
 * insert locks nothing of the parent, a delivery locks the parent's job row then its waitpoint,
 * and a cancel locks the child's. Several apis may route at once: the unique child key and the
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

  const refuse = (call: PendingChildCall, error: ChildError) =>
    deliver(call.parentRunId, call.stepSeq, {
      status: 'refused',
      run_id: null,
      output: null,
      error,
    });

  async function startOne(call: PendingChildCall): Promise<boolean> {
    const fields = { run_id: call.parentRunId, step_seq: call.stepSeq };
    const request = requestOf(call.request);
    if (request === null) {
      await refuse(call, { code: 'invalid_request', message: 'the step sent no usable request' });
      log.warn(fields, 'child run refused: malformed request');
      return false;
    }
    const depth = call.parentDepth + 1;
    if (depth > MAX_CALL_DEPTH) {
      await refuse(call, {
        code: 'call_depth_exceeded',
        message: `calls nest at most ${String(MAX_CALL_DEPTH)} deep`,
      });
      log.info({ ...fields, depth }, 'child run refused: too deep');
      return false;
    }
    const res = await uow.transaction((repos) =>
      opts.triggers.childIn(
        repos,
        { parentRunId: call.parentRunId, stepSeq: call.stepSeq, ...request, depth },
        log,
      ),
    );
    if (res.ok) {
      if (res.value.replayed !== true) {
        log.info(
          { ...fields, workflow_id: request.workflowId, child_run_id: res.value.runId },
          'child run started',
        );
      }
      return res.value.replayed !== true;
    }
    if (!REFUSED.has(res.error.code)) {
      // A full queue or a publish mid-start: the waitpoint stays pending for the next pass.
      log.info({ ...fields, code: res.error.code }, 'child run deferred');
      return false;
    }
    await refuse(call, { code: res.error.code, message: res.error.message });
    log.info({ ...fields, code: res.error.code }, 'child run refused');
    return false;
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
        log.warn({ err }, 'child run routing failed');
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
