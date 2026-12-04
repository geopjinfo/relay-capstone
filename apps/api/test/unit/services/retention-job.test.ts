import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { PurgeBatch, UnitOfWork } from '@relay/db';
import {
  createRetentionJob,
  RETENTION_MAX_ROUNDS,
  type RetentionRepos,
} from '../../../src/services/retention-service.js';

/** A job over in-memory repos; `batches` is what each purge transaction returns, in order. */
function setup(
  days: number | null,
  batches: PurgeBatch[],
  purgePrismBatch?: (days: number | null, limit: number) => Promise<boolean>,
) {
  const audits: unknown[] = [];
  const purgeCalls: [number, number][] = [];
  const purged: number[] = [];
  const repos: RetentionRepos = {
    retention: {
      runRetentionDays: () => Promise.resolve(days),
      setRunRetentionDays: () => Promise.reject(new Error('not used by the job')),
    },
    audit: {
      append: (row) => {
        audits.push(row);
        return Promise.resolve();
      },
    },
  };
  const apiUow: UnitOfWork<RetentionRepos> = { transaction: (fn) => fn(repos) };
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

  it('REQ-267: start and stop leave no timer behind', async () => {
    const { job } = setup(null, []);
    job.start();
    job.start();
    await job.stop();
    expect(await job.pass()).toBe(0);
  });
});
