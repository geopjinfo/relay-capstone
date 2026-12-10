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
        return Promise.resolve({ top: [{ orgId: 'org_a', due: reads }], other: 0 });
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
      [1, 2, 3].map((n) => ({ top: [{ orgId: 'org_a', due: n }], other: 0 })),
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
          : Promise.resolve({ top: [], other: 2 });
      },
      publish: (due) => published.push(due),
      log,
    });
    await until(() => published.length >= 2);
    await sampler.stop();
    expect(published[0]).toBeNull();
    expect(published[1]).toEqual({ top: [], other: 2 });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
