import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { NewAuditEvent, ExpiredDemoRun, UnitOfWork } from '@relay/db';
import type { CancelOutcome, CancelService } from '../../../src/services/cancel-service.js';
import { createDemoSweep, DEMO_SWEEP_SOURCE } from '../../../src/services/demo-sweep-service.js';
import { fail, ok, type Result } from '../../../src/services/result.js';

type CancelAnswer = 'ended' | 'requested' | 'terminal' | 'refused' | 'throw';

const run = (runId: string, status: ExpiredDemoRun['status'], cancelRequested = false) => ({
  runId,
  status,
  cancelRequested,
});

function setup(opts: {
  runs: ExpiredDemoRun[];
  answers?: Record<string, CancelAnswer>;
  eraseThrows?: boolean;
  visitorsDropped?: number;
}) {
  const cancelled: string[] = [];
  const erased: string[][] = [];
  const audit: NewAuditEvent[] = [];
  const warnings: string[] = [];
  const repos = {
    demo: {
      expiredRuns: () => Promise.resolve(opts.runs),
      dropExpired: () => Promise.resolve(opts.visitorsDropped ?? 0),
    },
    audit: {
      append: (r: NewAuditEvent) => {
        audit.push(r);
        return Promise.resolve();
      },
    },
  };
  const apiUow: UnitOfWork<typeof repos> = { transaction: (fn) => fn(repos) };
  const purge = {
    eraseRuns: (ids: readonly string[]) => {
      if (opts.eraseThrows === true) return Promise.reject(new Error('purge login down'));
      erased.push([...ids]);
      return Promise.resolve(ids);
    },
  };
  const purgeUow: UnitOfWork<{ readonly purge: typeof purge }> = {
    transaction: (fn) => fn({ purge }),
  };
  const cancel: Pick<CancelService, 'cancel'> = {
    cancel: (runId, _log, source): Promise<Result<CancelOutcome>> => {
      expect(source).toBe(DEMO_SWEEP_SOURCE);
      cancelled.push(runId);
      const a = opts.answers?.[runId] ?? 'ended';
      if (a === 'throw') return Promise.reject(new Error('db down'));
      if (a === 'terminal') return Promise.resolve(fail('run_already_terminal', 'no'));
      if (a === 'refused') return Promise.resolve(fail('internal_error', 'no'));
      return Promise.resolve(
        ok({
          runId,
          kind: a,
          status: a === 'ended' ? 'cancelled' : 'running',
          cancelRequestedAt: new Date(),
        }),
      );
    },
  };
  const log = Object.assign(pino({ level: 'silent' }), {
    warn: (_o: object, msg: string) => {
      warnings.push(msg);
    },
  });
  const sweep = createDemoSweep({
    apiUow,
    purgeUow,
    cancel,
    workspaceId: 'ws_default',
    batch: 100,
    everyMs: 1_000,
    log,
  });
  return { sweep, cancelled, erased, audit, warnings };
}

describe('the hosted trial sweep (REQ-486 part three)', () => {
  it('REQ-486: cancels live runs, erases finished ones and counts only what changed', async () => {
    const t = setup({
      runs: [
        run('run_q', 'queued'),
        run('run_w', 'waiting_approval'),
        run('run_held', 'running'),
        run('run_flagged', 'running', true),
        run('run_done', 'succeeded'),
        run('run_x', 'cancelled'),
      ],
      answers: { run_held: 'requested' },
      visitorsDropped: 1,
    });
    expect(await t.sweep.sweep()).toEqual({ cancelled: 2, erased: 2, visitors: 1 });
    // A run already asked to stop isn't asked again; a held one is asked but not counted yet.
    expect(t.cancelled).toEqual(['run_q', 'run_w', 'run_held']);
    expect(t.erased).toEqual([['run_done', 'run_x']]);
    expect(t.audit).toHaveLength(1);
    expect(t.audit[0]).toMatchObject({
      actorType: 'system',
      action: 'demo_sweep',
      summary: { cancelled: 2, erased: 2, visitors: 1 },
    });
  });

  it('REQ-486: a pass that changes nothing writes no audit row', async () => {
    const t = setup({
      runs: [run('run_flagged', 'running', true), run('run_held', 'running')],
      answers: { run_held: 'requested' },
    });
    expect(await t.sweep.sweep()).toEqual({ cancelled: 0, erased: 0, visitors: 0 });
    expect(t.audit).toEqual([]);
  });

  it('REQ-486: one failing cancel neither stops the others nor fails the pass', async () => {
    const t = setup({
      runs: [
        run('run_a', 'queued'),
        run('run_b', 'queued'),
        run('run_c', 'queued'),
        run('run_d', 'queued'),
      ],
      answers: { run_a: 'throw', run_b: 'refused', run_c: 'terminal' },
    });
    expect(await t.sweep.sweep()).toMatchObject({ cancelled: 1 });
    expect(t.cancelled).toEqual(['run_a', 'run_b', 'run_c', 'run_d']);
    expect(t.warnings).toEqual(['demo sweep cancel failed', 'demo sweep cancel refused']);
  });

  it('REQ-486: a failing erase fails the pass, and the next pass tries again', async () => {
    const t = setup({ runs: [run('run_done', 'succeeded')], eraseThrows: true });
    await expect(t.sweep.sweep()).rejects.toThrow('purge login down');
    expect(t.audit).toEqual([]);
  });
});
