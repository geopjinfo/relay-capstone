import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { startOrgDueSampler, type OrgDueRead } from '../../../src/runner/org-due-sampler.js';

const log = pino({ level: 'silent' });
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
};

describe('org due sampler', () => {
  it('REQ-745: reads at start and on every interval, never at scrape time, and stops cleanly', async () => {
    const published: (OrgDueRead | null)[] = [];
    let reads = 0;
    const sampler = startOrgDueSampler(5, {
      read: () => {
        reads += 1;
        return Promise.resolve({ top: [{ orgId: 'org_a', due: reads }], other: 0, partial: false });
      },
      publish: (due) => published.push(due),
      log,
    });
    expect(reads).toBe(1);
    await until(() => published.length >= 3);
    await sampler.stop();
    const after = reads;
    await new Promise((r) => setTimeout(r, 20));
    expect(reads).toBe(after);
    expect(published.slice(0, 3)).toEqual(
      [1, 2, 3].map((n) => ({ top: [{ orgId: 'org_a', due: n }], other: 0, partial: false })),
    );
    await sampler.stop();
  });

  it('REQ-745: a failed read is logged and clears the gauge; the next read fills it again', async () => {
    const warn = vi.spyOn(log, 'warn');
    const published: (OrgDueRead | null)[] = [];
    let reads = 0;
    const sampler = startOrgDueSampler(5, {
      read: () => {
        reads += 1;
        return reads === 1
          ? Promise.reject(new Error('connection refused'))
          : Promise.resolve({ top: [], other: 2, partial: false });
      },
      publish: (due) => published.push(due),
      log,
    });
    await until(() => published.length >= 2);
    await sampler.stop();
    expect(published[0]).toBeNull();
    expect(published[1]).toEqual({ top: [], other: 2, partial: false });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('REQ-745: a pass skipped because another worker holds the read lock keeps the last values', async () => {
    const published: (OrgDueRead | null)[] = [];
    let reads = 0;
    const sampler = startOrgDueSampler(5, {
      read: () => {
        reads += 1;
        return Promise.resolve(
          reads === 2 ? null : { top: [{ orgId: 'org_a', due: reads }], other: 0, partial: false },
        );
      },
      publish: (due) => published.push(due),
      log,
    });
    await until(() => reads >= 3 && published.length >= 2);
    await sampler.stop();
    // Nothing published for the skipped pass: neither a clear nor a stale copy.
    expect(published.slice(0, 2)).toEqual([
      { top: [{ orgId: 'org_a', due: 1 }], other: 0, partial: false },
      { top: [{ orgId: 'org_a', due: 3 }], other: 0, partial: false },
    ]);
  });

  it('REQ-745: a read that ran out of budget is published as lower bounds and logged', async () => {
    const warn = vi.spyOn(log, 'warn');
    const published: (OrgDueRead | null)[] = [];
    const partial = { top: [{ orgId: 'org_a', due: 10_000 }], other: 90_000, partial: true };
    const sampler = startOrgDueSampler(60_000, {
      read: () => Promise.resolve(partial),
      publish: (due) => published.push(due),
      log,
    });
    await until(() => published.length >= 1);
    await sampler.stop();
    expect(published).toEqual([partial]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('budget'));
    warn.mockRestore();
  });

  it('REQ-745: a throw while handling a failed read is logged, never an unhandled rejection', async () => {
    const error = vi.spyOn(log, 'error');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let reads = 0;
    const sampler = startOrgDueSampler(5, {
      read: () => {
        reads += 1;
        return Promise.reject(new Error('connection refused'));
      },
      publish: () => {
        throw new Error('registry gone');
      },
      log,
    });
    await until(() => reads >= 2);
    await sampler.stop();
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
