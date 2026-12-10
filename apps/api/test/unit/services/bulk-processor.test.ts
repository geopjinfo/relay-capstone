import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { BulkActionRepository, BulkItemResult, ClaimedBulkItem, UnitOfWork } from '@relay/db';
import {
  BULK_MAX_ATTEMPTS,
  createBulkProcessor,
  type BulkProcessorRepos,
} from '../../../src/services/bulk-action-service.js';
import type { CancelService } from '../../../src/services/cancel-service.js';
import { fail, ok } from '../../../src/services/result.js';
import type { TriggerService } from '../../../src/services/trigger-service.js';

const unused = (): Promise<never> => Promise.reject(new Error('not used by the processor'));

type Behaviour = 'ok' | 'changed' | 'throw' | 'refused' | 'full' | 'orgFull' | 'plan';

/** Pending items in memory; `behaviour` says what each run's re-run does. */
function setup(behaviour: Record<string, Behaviour>, perTick = 10) {
  const pending = Object.keys(behaviour).map((runId) => ({ runId, attempts: 0, held: false }));
  const delays: number[] = [];
  const finished = new Map<string, BulkItemResult>();
  const metrics: string[] = [];
  const item = (runId: string, attempts: number): ClaimedBulkItem => ({
    bulkActionId: 'bulk_1',
    runId,
    action: 'rerun',
    version: 'current',
    attempts,
    source: { actorType: 'system', actorId: null, channel: 'api', requestId: null, traceId: null },
  });
  const bulkActions: BulkActionRepository = {
    create: unused,
    get: unused,
    stop: unused,
    // Lowest seq first, like the real claim; an item held back by a retry waits.
    claimNext: () => {
      const p = pending.find((x) => !finished.has(x.runId) && !x.held);
      return Promise.resolve(p === undefined ? null : item(p.runId, p.attempts));
    },
    finishItem: (_id, runId, result) => {
      if (finished.has(runId)) return Promise.resolve(false);
      finished.set(runId, result);
      return Promise.resolve(true);
    },
    bumpAttempts: (_id, runId, delaySeconds) => {
      const p = pending.find((x) => x.runId === runId);
      if (p === undefined || finished.has(runId)) return Promise.resolve(null);
      p.attempts += 1;
      p.held = true;
      delays.push(delaySeconds);
      return Promise.resolve(p.attempts);
    },
    finishDrained: () => Promise.resolve(0),
  };
  const repos: BulkProcessorRepos = {
    bulkActions,
    jobs: {
      lockForUpdate: unused,
      endUnleased: unused,
      makeDueNow: unused,
      enqueue: unused,
    },
    runs: {
      load: unused,
      requestCancel: unused,
      limitCancelError: unused,
      cancelUnleased: unused,
      createQueued: unused,
    },
    steps: { hasOpenDispatching: unused, cancelUnleasedWaits: unused },
    approvals: { closePending: unused },
    waitpoints: { closePending: unused },
    audit: { append: unused },
    workflows: { getTriggerTarget: unused },
  };
  // Like the real one: a failed result or a throw leaves nothing behind (no writes to undo here,
  // since finishItem is only reached on success).
  const uow: UnitOfWork<BulkProcessorRepos> = { transaction: (fn) => fn(repos) };
  const triggers: Pick<TriggerService, 'rerunIn'> = {
    rerunIn: (_repos, runId) => {
      const b = behaviour[runId];
      if (b === 'throw') return Promise.reject(new Error('connection reset'));
      if (b === 'changed') return Promise.resolve(fail('workflow_changed', 'moved'));
      if (b === 'full') return Promise.resolve(fail('queue_full', 'backlog'));
      if (b === 'refused') return Promise.resolve(fail('secret_missing', 'no secret'));
      if (b === 'orgFull') return Promise.resolve(fail('org_queue_full', 'org backlog'));
      if (b === 'plan') return Promise.resolve(fail('plan_limit_reached', 'no runs left'));
      return Promise.resolve(ok({ runId: `new_${runId}`, rerunOf: runId, workflowVersion: 1 }));
    },
  };
  const cancel: Pick<CancelService, 'cancelIn'> = { cancelIn: unused };
  const processor = createBulkProcessor({
    uow,
    cancel,
    triggers,
    perTick,
    everyMs: 1_000,
    log: pino({ level: 'silent' }),
    metrics: {
      bulkItem: (action, outcome) => metrics.push(`${action}:${outcome}`),
      runCancelled: () => undefined,
    },
  });
  /** The retry delay passing: held items may be claimed again. */
  const release = () => {
    for (const p of pending) p.held = false;
  };
  return { processor, finished, metrics, delays, release };
}

describe('bulk processor (REQ-232)', () => {
  it('REQ-232: works at most the per-tick cap', async () => {
    const { processor, finished } = setup({ a: 'ok', b: 'ok', c: 'ok' }, 2);
    expect(await processor.tick()).toBe(2);
    expect(finished.size).toBe(2);
    expect(await processor.tick()).toBe(1);
    expect(await processor.tick()).toBe(0);
    expect(finished.get('a')).toEqual({ outcome: 'done', newRunId: 'new_a' });
  });

  it('REQ-232: a transient failure or a throw is held back, tried again later, then recorded as failed', async () => {
    const { processor, finished, metrics, delays, release } = setup(
      { moved: 'changed', down: 'throw' },
      10,
    );
    // Each item is tried once per tick: a retried one waits for its delay, not the next claim.
    expect(await processor.tick()).toBe(2);
    expect(finished.size).toBe(0);
    expect(await processor.tick()).toBe(0);
    for (let i = 1; i < BULK_MAX_ATTEMPTS; i += 1) {
      release();
      expect(await processor.tick()).toBe(2);
    }
    expect(finished.get('moved')).toEqual({ outcome: 'failed', code: 'workflow_changed' });
    expect(finished.get('down')).toEqual({ outcome: 'failed', code: 'internal_error' });
    // 5 s after the first failure, 10 s after the second.
    expect(delays).toEqual([5, 5, 10, 10, 15, 15]);
    expect(metrics.filter((m) => m === 'rerun:retry')).toHaveLength(2 * (BULK_MAX_ATTEMPTS - 1));
    expect(metrics.filter((m) => m === 'rerun:failed')).toHaveLength(2);
  });

  it('REQ-261: a re-run refused by queue admission is held back and tried again, like a transient failure', async () => {
    const { processor, finished, metrics, release } = setup({ busy: 'full' }, 10);
    expect(await processor.tick()).toBe(1);
    expect(finished.size).toBe(0);
    expect(metrics).toEqual(['rerun:retry']);
    release();
    expect(await processor.tick()).toBe(1);
    expect(finished.size).toBe(0);
  });

  it('REQ-743: a re-run refused by org queue admission is held back and tried again', async () => {
    const { processor, finished, metrics, release } = setup({ busy: 'orgFull' }, 10);
    expect(await processor.tick()).toBe(1);
    expect(finished.size).toBe(0);
    expect(metrics).toEqual(['rerun:retry']);
    release();
    expect(await processor.tick()).toBe(1);
    expect(finished.size).toBe(0);
  });

  it('REQ-232: a refused run is failed with its code at once, and the next run still goes', async () => {
    const { processor, finished, metrics } = setup({ refused: 'refused', fine: 'ok' });
    expect(await processor.tick()).toBe(2);
    expect(finished.get('refused')).toEqual({ outcome: 'failed', code: 'secret_missing' });
    expect(finished.get('fine')).toMatchObject({ outcome: 'done' });
    expect(metrics.sort()).toEqual(['rerun:done', 'rerun:failed']);
  });

  it('REQ-752: a re-run past the plan is failed with plan_limit_reached at once, not retried', async () => {
    const { processor, finished, metrics, delays } = setup({ over: 'plan' });
    expect(await processor.tick()).toBe(1);
    expect(finished.get('over')).toEqual({ outcome: 'failed', code: 'plan_limit_reached' });
    expect(delays).toEqual([]);
    expect(metrics).toEqual(['rerun:failed']);
  });

  it('REQ-232: start and stop leave no timer behind', async () => {
    const { processor } = setup({});
    processor.start();
    processor.start();
    await processor.stop();
    expect(await processor.tick()).toBe(0);
  });
});
