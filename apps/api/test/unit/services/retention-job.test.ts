import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { PurgeBatch, UnitOfWork } from '@relay/db';
import { parsePlanLimits, type OrgPlan } from '@relay/engine';
import {
  createRetentionJob,
  RETENTION_MAX_ROUNDS,
  type RetentionJobRepos,
} from '../../../src/services/retention-service.js';

/** A job over in-memory repos; `batches` is what each purge transaction returns, in order. */
function setup(
  days: number | null,
  batches: PurgeBatch[],
  purgePrismBatch?: (days: number | null, limit: number) => Promise<boolean>,
  plan: OrgPlan | null | Error = null,
) {
  const audits: unknown[] = [];
  const purgeCalls: [number, number][] = [];
  const purged: number[] = [];
  const repos: RetentionJobRepos = {
    retention: {
      runRetentionDays: () => Promise.resolve(days),
      setRunRetentionDays: () => Promise.reject(new Error('not used by the job')),
    },
    plans: {
      current: () => (plan instanceof Error ? Promise.reject(plan) : Promise.resolve(plan)),
    },
    audit: {
      append: (row) => {
        audits.push(row);
        return Promise.resolve();
      },
    },
  };
  const apiUow: UnitOfWork<RetentionJobRepos> = { transaction: (fn) => fn(repos) };
  const purgeUow: UnitOfWork<{
    readonly purge: { purgeBatch(d: number, l: number): Promise<PurgeBatch> };
  }> = {
    transaction: (fn) =>
      fn({
        purge: {
          purgeBatch: (d, l) => {
            purgeCalls.push([d, l]);
            return Promise.resolve(batches.shift() ?? { purged: 0, held: 0, full: false });
          },
        },
      }),
  };
  const job = createRetentionJob({
    apiUow,
    purgeUow,
    ...(purgePrismBatch === undefined ? {} : { purgePrismBatch }),
    workspaceId: 'ws_default',
    batch: 100,
    everyMs: 60_000,
    log: pino({ level: 'silent' }),
    metrics: { runsPurged: (n) => purged.push(n) },
  });
  return { job, audits, purgeCalls, purged };
}

describe('retention job (REQ-267)', () => {
  it('REQ-267: with no retention set, it never touches the purge role', async () => {
    const { job, purgeCalls, audits } = setup(null, []);
    expect(await job.pass()).toBe(0);
    expect(purgeCalls).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('REQ-267: runs full batches until a short one, auditing and counting each that deleted runs', async () => {
    const { job, purgeCalls, audits, purged } = setup(30, [
      { purged: 100, held: 0, full: true },
      { purged: 98, held: 2, full: true },
      { purged: 7, held: 0, full: false },
    ]);
    expect(await job.pass()).toBe(205);
    expect(purgeCalls).toEqual([
      [30, 100],
      [30, 100],
      [30, 100],
    ]);
    expect(purged).toEqual([100, 98, 7]);
    expect(audits).toHaveLength(3);
    expect(audits[1]).toMatchObject({
      actorType: 'system',
      channel: 'system',
      area: 'data',
      action: 'purge_batch',
      targetType: 'workspace',
      targetId: 'ws_default',
      outcome: 'success',
      summary: { older_than_days: 30, purged: 98, held: 2 },
    });
  });

  it('REQ-267: stops when a full batch deleted nothing, so held runs are not spun on', async () => {
    const { job, purgeCalls, audits } = setup(30, [
      { purged: 0, held: 100, full: true },
      { purged: 100, held: 0, full: true },
    ]);
    expect(await job.pass()).toBe(0);
    expect(purgeCalls).toHaveLength(1);
    expect(audits).toEqual([]);
  });

  it('REQ-267: a pass is capped at its rounds, and the next tick goes on', async () => {
    const full = { purged: 1, held: 0, full: true };
    const { job, purgeCalls } = setup(
      1,
      Array.from({ length: 50 }, () => ({ ...full })),
    );
    expect(await job.pass()).toBe(RETENTION_MAX_ROUNDS);
    expect(purgeCalls).toHaveLength(RETENTION_MAX_ROUNDS);
  });

  it('REQ-596: runs Prism batches with the workspace setting, even when run retention is off', async () => {
    for (const days of [null, 30]) {
      const calls: [number | null, number][] = [];
      const { job } = setup(days, [], (retention, limit) => {
        calls.push([retention, limit]);
        return Promise.resolve(calls.length === 1);
      });
      expect(await job.pass()).toBe(0);
      expect(calls).toEqual([
        [days, 100],
        [days, 100],
      ]);
    }
  });

  it('REQ-596: caps full Prism batches per pass', async () => {
    let calls = 0;
    const { job } = setup(null, [], () => {
      calls += 1;
      return Promise.resolve(true);
    });
    await job.pass();
    expect(calls).toBe(RETENTION_MAX_ROUNDS);
  });

  const planOf = (retention_days: number | null): OrgPlan => ({
    planKey: 'team',
    limits: parsePlanLimits({ retention_days }),
  });

  it("REQ-753: the org plan's retention applies when the workspace keeps everything", async () => {
    const { job, purgeCalls, audits } = setup(
      null,
      [{ purged: 4, held: 0, full: false }],
      undefined,
      planOf(30),
    );
    expect(await job.pass()).toBe(4);
    expect(purgeCalls).toEqual([[30, 100]]);
    expect(audits[0]).toMatchObject({
      summary: { older_than_days: 30, workspace_days: null, plan_days: 30 },
    });
  });

  it('REQ-753: the shorter of the workspace setting and the plan wins', async () => {
    for (const [ws, plan, used] of [
      [90, 30, 30],
      [7, 30, 7],
    ] as const) {
      const { job, purgeCalls, audits } = setup(
        ws,
        [{ purged: 1, held: 0, full: false }],
        undefined,
        planOf(plan),
      );
      await job.pass();
      expect(purgeCalls).toEqual([[used, 100]]);
      expect(audits[0]).toMatchObject({
        summary: { older_than_days: used, workspace_days: ws, plan_days: plan },
      });
    }
  });

  it('REQ-753: an unlimited plan or no plan row leaves the workspace setting alone', async () => {
    for (const plan of [planOf(null), null]) {
      const { job, purgeCalls } = setup(null, [], undefined, plan);
      await job.pass();
      expect(purgeCalls).toEqual([]);
      const set = setup(14, [], undefined, plan);
      await set.job.pass();
      expect(set.purgeCalls).toEqual([[14, 100]]);
    }
  });

  it("REQ-753: an unreadable plan leaves the workspace's own setting in force", async () => {
    const { job, purgeCalls } = setup(14, [], undefined, new Error('malformed plan limits'));
    await job.pass();
    expect(purgeCalls).toEqual([[14, 100]]);
    const off = setup(null, [], undefined, new Error('malformed plan limits'));
    await off.job.pass();
    expect(off.purgeCalls).toEqual([]);
  });

  it('REQ-753: Prism batches use the same effective retention', async () => {
    const calls: (number | null)[] = [];
    const { job } = setup(
      null,
      [],
      (days) => {
        calls.push(days);
        return Promise.resolve(false);
      },
      planOf(10),
    );
    await job.pass();
    expect(calls).toEqual([10]);
  });

  it('REQ-267: start and stop leave no timer behind', async () => {
    const { job } = setup(null, []);
    job.start();
    job.start();
    await job.stop();
    expect(await job.pass()).toBe(0);
  });
});
