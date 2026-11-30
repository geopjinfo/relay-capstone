import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { CancelReason, RunRepository, UnitOfWork } from '@relay/db';
import type { CancelService } from '../../../src/services/cancel-service.js';
import {
  createLimitsSweeper,
  LIMITS_SOURCE,
} from '../../../src/services/limits-sweeper-service.js';
import { fail, ok } from '../../../src/services/result.js';

type Due = { readonly runId: string; readonly reason: CancelReason };

/** A scan that hands out `due` in batches, dropping each run the cancel ended. */
function setup(
  due: Due[],
  refuse: Record<string, 'run_already_terminal' | 'boom' | 'throw'> = {},
  batch = 2,
) {
  const live = [...due];
  const calls: { runId: string; reason: CancelReason | undefined; source: unknown }[] = [];
  const warnings: string[] = [];
  const runs: Pick<RunRepository, 'overLimits'> = {
    overLimits: ({ limit }) => Promise.resolve(live.slice(0, limit)),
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
  const log = pino({ level: 'silent' });
  const logged = Object.assign(log, {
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
    log: logged,
  });
  return { sweeper, calls, warnings };
}

describe('limits sweeper (REQ-234, D-381)', () => {
  it('REQ-234: cancels every due run with its reason as the system, batch after batch', async () => {
    const { sweeper, calls } = setup([
      { runId: 'a', reason: 'queue_ttl_expired' },
      { runId: 'b', reason: 'run_timeout' },
      { runId: 'c', reason: 'run_timeout' },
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
        { runId: 'gone', reason: 'run_timeout' },
        { runId: 'stuck', reason: 'run_timeout' },
        { runId: 'broken', reason: 'run_timeout' },
      ],
      { gone: 'run_already_terminal', stuck: 'boom', broken: 'throw' },
      3,
    );
    expect(await sweeper.sweep()).toBe(0);
    expect(calls.map((c) => c.runId)).toEqual(['gone', 'stuck', 'broken']);
    expect(warnings).toEqual(['limit cancel refused', 'limit cancel failed']);
  });

  it('REQ-234: a full batch where nothing could be cancelled ends the pass rather than spinning', async () => {
    const { sweeper, calls } = setup(
      [
        { runId: 'x', reason: 'run_timeout' },
        { runId: 'y', reason: 'run_timeout' },
        { runId: 'z', reason: 'run_timeout' },
      ],
      { x: 'boom', y: 'boom' },
    );
    expect(await sweeper.sweep()).toBe(0);
    expect(calls.map((c) => c.runId)).toEqual(['x', 'y']);
  });
});
