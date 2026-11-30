import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { CancelReason, OverLimit, RunRepository, UnitOfWork } from '@relay/db';
import type { CancelService } from '../../../src/services/cancel-service.js';
import {
  createLimitsSweeper,
  LIMITS_SOURCE,
} from '../../../src/services/limits-sweeper-service.js';
import { fail, ok } from '../../../src/services/result.js';

type Refusal = 'run_already_terminal' | 'boom' | 'throw';

const due = (runId: string, reason: CancelReason = 'run_timeout', at = 0): OverLimit => ({
  runId,
  reason,
  createdAt: new Date(Date.UTC(2026, 10, 30, 0, 0, at)),
});

/** A scan over `rows` that pages like the repository and drops each run the cancel ended. */
function setup(rows: OverLimit[], refuse: Record<string, Refusal> = {}, batch = 2) {
  const live = [...rows];
  const calls: { runId: string; reason: CancelReason | undefined; source: unknown }[] = [];
  const warnings: string[] = [];
  const runs: Pick<RunRepository, 'overLimits'> = {
    overLimits: ({ limit, after }) =>
      Promise.resolve(
        live
          .filter(
            (d) =>
              after === undefined ||
              d.createdAt > after.createdAt ||
              (d.createdAt.getTime() === after.createdAt.getTime() && d.runId > after.runId),
          )
          .slice(0, limit),
      ),
  };
  const uow: UnitOfWork<{ readonly runs: Pick<RunRepository, 'overLimits'> }> = {
    transaction: (fn) => fn({ runs }),
  };
  const cancel: Pick<CancelService, 'cancel'> = {
    cancel: (runId, _log, source, reason) => {
      calls.push({ runId, reason, source });
      const r = refuse[runId];
      if (r === 'throw') return Promise.reject(new Error('db down'));
      if (r === undefined || r === 'run_already_terminal') {
        live.splice(
          live.findIndex((d) => d.runId === runId),
          1,
        );
      }
      if (r === undefined)
        return Promise.resolve(
          ok({ runId, kind: 'ended', status: 'cancelled', cancelRequestedAt: new Date() }),
        );
      return Promise.resolve(fail(r === 'boom' ? 'internal_error' : r, 'no'));
    },
  };
  const log = Object.assign(pino({ level: 'silent' }), {
    warn: (_o: object, msg: string) => {
      warnings.push(msg);
    },
  });
  const sweeper = createLimitsSweeper({
    uow,
    cancel,
    queueTtlSeconds: 60,
    everyMs: 1_000,
    batch,
    log,
  });
  return { sweeper, calls, warnings };
}

describe('limits sweeper (REQ-234, D-381)', () => {
  it('REQ-234: cancels every due run with its reason as the system, batch after batch', async () => {
    const { sweeper, calls } = setup([
      due('a', 'queue_ttl_expired', 1),
      due('b', 'run_timeout', 2),
      due('c', 'run_timeout', 3),
    ]);
    expect(await sweeper.sweep()).toBe(3);
    expect(calls.map((c) => [c.runId, c.reason])).toEqual([
      ['a', 'queue_ttl_expired'],
      ['b', 'run_timeout'],
      ['c', 'run_timeout'],
    ]);
    for (const c of calls) expect(c.source).toBe(LIMITS_SOURCE);
    expect(LIMITS_SOURCE).toMatchObject({ actorType: 'system', actorId: null, channel: 'system' });
  });

  it('REQ-234: a run that ended meanwhile is skipped quietly; a refusal or error is logged and the rest go on', async () => {
    const { sweeper, calls, warnings } = setup(
      [
        due('gone', 'run_timeout', 1),
        due('stuck', 'run_timeout', 2),
        due('broken', 'run_timeout', 3),
      ],
      { gone: 'run_already_terminal', stuck: 'boom', broken: 'throw' },
    );
    expect(await sweeper.sweep()).toBe(0);
    expect(calls.map((c) => c.runId)).toEqual(['gone', 'stuck', 'broken']);
    expect(warnings).toEqual(['limit cancel refused', 'limit cancel failed']);
  });

  it('REQ-234: runs that keep failing at the front never hide newer due runs', async () => {
    const { sweeper, calls } = setup(
      [due('x', 'run_timeout', 1), due('y', 'run_timeout', 2), due('z', 'run_timeout', 3)],
      { x: 'boom', y: 'boom' },
    );
    expect(await sweeper.sweep()).toBe(1);
    expect(calls.map((c) => c.runId)).toEqual(['x', 'y', 'z']);
  });

  it('REQ-234: a pass that stops at its batch cap resumes there next time, then starts over', async () => {
    const failing = Array.from({ length: 12 }, (_, i) =>
      due(`f${String(i).padStart(2, '0')}`, 'run_timeout', i),
    );
    const refuse: Record<string, Refusal> = Object.fromEntries(
      failing.map((d) => [d.runId, 'boom' as const]),
    );
    const { sweeper, calls } = setup([...failing, due('ok', 'run_timeout', 30)], refuse, 1);
    expect(await sweeper.sweep()).toBe(0);
    expect(calls).toHaveLength(10);
    expect(await sweeper.sweep()).toBe(1);
    expect(calls.slice(10).map((c) => c.runId)).toEqual(['f10', 'f11', 'ok']);
    calls.length = 0;
    await sweeper.sweep();
    expect(calls[0]?.runId).toBe('f00');
  });

  it('REQ-234: start sweeps on its interval, and stop waits for a pass in flight and ends the loop', async () => {
    vi.useFakeTimers();
    try {
      const { sweeper, calls } = setup([due('a', 'run_timeout', 1)]);
      sweeper.start();
      sweeper.start();
      expect(calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls.map((c) => c.runId)).toEqual(['a']);
      await sweeper.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
