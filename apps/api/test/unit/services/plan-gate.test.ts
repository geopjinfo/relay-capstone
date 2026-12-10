import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { OrgUsageTimeoutError } from '@relay/db';
import { UNLIMITED_PLAN, type PlanLimits } from '@relay/engine';
import { createMemoryCache } from '../../../src/adapters/memory-cache.js';
import { toErrorResult } from '../../../src/controllers/http-result.js';
import {
  createOrgStorageTotals,
  type OrgStorageTotal,
} from '../../../src/lib/org-storage-totals.js';
import {
  orgQueueAdmits,
  planAdmits,
  planAdmitsStorage,
  storageBusy,
  type StorageAdded,
} from '../../../src/services/plan-gate.js';

const log = pino({ level: 'silent' });

/** A storage gate with its own empty cache, so every check reads the org. */
const gate = () => ({
  log,
  totals: createOrgStorageTotals({ cache: createMemoryCache<OrgStorageTotal>() }),
});

function repos(limits: Partial<PlanLimits> | null, used: number) {
  const counted: string[] = [];
  return {
    counted,
    repos: {
      plans: {
        current: () =>
          Promise.resolve(
            limits === null
              ? null
              : { planKey: 'free', limits: { ...UNLIMITED_PLAN.limits, ...limits } },
          ),
      },
      planUsage: {
        used: (metric: string) => {
          counted.push(metric);
          return Promise.resolve(used);
        },
      },
    },
  };
}

describe('plan gate (REQ-752)', () => {
  it('REQ-752: a create past the plan is a 409 with a stable code, the limit key, the use and what to do', async () => {
    const r = repos({ workflows: 10 }, 10);
    const res = await planAdmits(r.repos, 'workflows', log);
    if (res.ok) throw new Error('expected a refusal');
    const http = toErrorResult(res.error);
    expect(http.status).toBe(409);
    expect(ErrorBody.parse(http.body)).toEqual({
      error: {
        code: 'plan_limit_reached',
        message:
          "This organization's plan allows 10 workflows and 10 are used; move to a larger plan to add more",
        details: [
          { code: 'plan_limit_reached', path: 'plan.limits.workflows', message: '10 of 10 used' },
        ],
      },
    });
  });

  it('REQ-752: a limit of 0 refuses the first one', async () => {
    const res = await planAdmits(repos({ members: 0 }, 0).repos, 'members', log);
    expect(res.ok ? null : res.error.code).toBe('plan_limit_reached');
  });

  it('REQ-752: an org with no plan row or no limit on the key is not counted', async () => {
    const none = repos(null, 99);
    expect(await planAdmits(none.repos, 'workspaces', log)).toEqual({ ok: true, value: null });
    const unset = repos({ workflows: 3 }, 99);
    expect(await planAdmits(unset.repos, 'workspaces', log)).toEqual({ ok: true, value: null });
    expect([...none.counted, ...unset.counted]).toEqual([]);
  });

  it('REQ-752: the last one the plan allows is admitted with a warning at 100%', async () => {
    expect(await planAdmits(repos({ workflows: 10 }, 9).repos, 'workflows', log)).toEqual({
      ok: true,
      value: { limit: 'workflows', used: 10, max: 10 },
    });
  });

  it('REQ-752: a members or workspaces refusal says what frees a seat, and only a larger plan adds a workspace', async () => {
    const members = await planAdmits(repos({ members: 3 }, 3).repos, 'members', log);
    expect(members.ok ? null : members.error.message).toBe(
      "This organization's plan allows 3 members and 3 are used; remove a member or move to a larger plan to add more",
    );
    const spaces = await planAdmits(repos({ workspaces: 1 }, 1).repos, 'workspaces', log);
    expect(spaces.ok ? null : spaces.error).toMatchObject({
      message:
        "This organization's plan allows 1 workspaces and 1 are used; move to a larger plan to add more",
      details: [{ path: 'plan.limits.workspaces', message: '1 of 1 used' }],
    });
  });

  it('REQ-752: someone already counted is admitted at the limit without a count, asked only when there is a limit', async () => {
    let asked = 0;
    const already = () => {
      asked += 1;
      return Promise.resolve(true);
    };
    const full = repos({ members: 3 }, 3);
    expect(await planAdmits(full.repos, 'members', log, already)).toEqual({
      ok: true,
      value: null,
    });
    expect(full.counted).toEqual([]);
    const unlimited = repos({}, 3);
    expect(await planAdmits(unlimited.repos, 'members', log, already)).toEqual({
      ok: true,
      value: null,
    });
    expect(asked).toBe(1);
  });
});

function queueRepos(limits: Partial<PlanLimits> | null, queued: number) {
  const caps: number[] = [];
  return {
    caps,
    repos: {
      plans: {
        current: () =>
          Promise.resolve(
            limits === null
              ? null
              : { planKey: 'free', limits: { ...UNLIMITED_PLAN.limits, ...limits } },
          ),
      },
      planUsage: {
        queuedUpTo: (cap: number) => {
          caps.push(cap);
          return Promise.resolve(Math.min(queued, cap));
        },
      },
    },
  };
}

describe('org queue admission (REQ-743)', () => {
  it("REQ-743: a run past the plan's queued_jobs is a 429 org_queue_full with Retry-After, the limit key and the count", async () => {
    const r = queueRepos({ queued_jobs: 50 }, 80);
    const res = await orgQueueAdmits(r.repos, log, 30);
    if (res === null) throw new Error('expected a refusal');
    const http = toErrorResult(res);
    expect(http.status).toBe(429);
    expect(http.headers).toMatchObject({ 'retry-after': '30' });
    expect(ErrorBody.parse(http.body)).toEqual({
      error: {
        code: 'org_queue_full',
        message:
          "This organization's plan allows 50 runs waiting for a worker and 50 or more are waiting; retry after Retry-After seconds, or move to a larger plan",
        details: [
          {
            code: 'org_queue_full',
            path: 'plan.limits.queued_jobs',
            message: '50 or more of 50 waiting',
          },
        ],
      },
    });
    // The count stops at the limit, so a deep backlog costs no more than the limit.
    expect(r.caps).toEqual([50]);
  });

  it('REQ-743: one under the limit is admitted, and a limit of 0 refuses the first', async () => {
    expect(await orgQueueAdmits(queueRepos({ queued_jobs: 50 }, 49).repos, log, 30)).toBeNull();
    const zero = await orgQueueAdmits(queueRepos({ queued_jobs: 0 }, 0).repos, log, 30);
    expect(zero?.code).toBe('org_queue_full');
  });

  it('REQ-743: an org with no plan row or no queued_jobs limit is not counted', async () => {
    const none = queueRepos(null, 99);
    expect(await orgQueueAdmits(none.repos, log, 30)).toBeNull();
    const unset = queueRepos({ runs_per_month: 3 }, 99);
    expect(await orgQueueAdmits(unset.repos, log, 30)).toBeNull();
    expect([...none.caps, ...unset.caps]).toEqual([]);
  });

  it('REQ-743: a limit past int4, which plan limits allow, is no cap and is not counted', async () => {
    const huge = queueRepos({ queued_jobs: 3_000_000_000 }, 99);
    expect(await orgQueueAdmits(huge.repos, log, 30)).toBeNull();
    expect(huge.caps).toEqual([]);
  });
});

describe('plan storage gate (REQ-752 part four)', () => {
  function storage(limits: Partial<PlanLimits> | null, used: number) {
    const reads: string[] = [];
    return {
      reads,
      repos: {
        plans: {
          orgLimits: () =>
            Promise.resolve({
              orgId: 'org_a',
              limits: limits === null ? null : { ...UNLIMITED_PLAN.limits, ...limits },
            }),
        },
        planUsage: {
          storage: () => {
            reads.push('storage');
            return Promise.resolve(used);
          },
        },
      },
      adding: (bytes: number) => () => {
        reads.push('size');
        return Promise.resolve(bytes);
      },
    };
  }

  it('REQ-752: a write that would pass storage_bytes is a 409 that says the limit, the use and what to do', async () => {
    const s = storage({ storage_bytes: 1_000 }, 900);
    const res = await planAdmitsStorage(s.repos, s.adding(200), gate());
    if (res.ok) throw new Error('expected a refusal');
    const http = toErrorResult(res.error);
    expect(http.status).toBe(409);
    expect(ErrorBody.parse(http.body)).toEqual({
      error: {
        code: 'plan_limit_reached',
        message:
          "This organization's plan allows 1000 bytes of storage and 900 are used, and this would add 200; delete knowledge-base documents or samples, or move to a larger plan, to store more",
        details: [
          {
            code: 'plan_limit_reached',
            path: 'plan.limits.storage_bytes',
            message: '900 of 1000 used',
          },
        ],
      },
    });
  });

  it('REQ-752: at 100% even a small write is refused', async () => {
    const s = storage({ storage_bytes: 1_000 }, 1_000);
    const res = await planAdmitsStorage(s.repos, s.adding(1), gate());
    expect(res.ok ? null : res.error.code).toBe('plan_limit_reached');
  });

  it('REQ-752: a write under 80% has no warning; from 80% it counts its own bytes in the warning', async () => {
    const low = storage({ storage_bytes: 1_000 }, 100);
    expect(await planAdmitsStorage(low.repos, low.adding(100), gate())).toEqual({
      ok: true,
      value: null,
    });
    const high = storage({ storage_bytes: 1_000 }, 700);
    expect(await planAdmitsStorage(high.repos, high.adding(150), gate())).toEqual({
      ok: true,
      value: { limit: 'storage_bytes', used: 850, max: 1_000 },
    });
    const full = storage({ storage_bytes: 1_000 }, 700);
    expect(await planAdmitsStorage(full.repos, full.adding(300), gate())).toEqual({
      ok: true,
      value: { limit: 'storage_bytes', used: 1_000, max: 1_000 },
    });
  });

  it('REQ-752: no plan row or no storage limit sizes and reads nothing', async () => {
    const none = storage(null, 10_000);
    expect(await planAdmitsStorage(none.repos, none.adding(5), gate())).toEqual({
      ok: true,
      value: null,
    });
    const unset = storage({ workflows: 1 }, 10_000);
    expect(await planAdmitsStorage(unset.repos, unset.adding(5), gate())).toEqual({
      ok: true,
      value: null,
    });
    expect([...none.reads, ...unset.reads]).toEqual([]);
  });

  it("REQ-752: a write that doesn't grow storage passes a spent limit without reading the org", async () => {
    const s = storage({ storage_bytes: 0 }, 10_000);
    expect(await planAdmitsStorage(s.repos, s.adding(0), gate())).toEqual({
      ok: true,
      value: null,
    });
    expect(s.reads).toEqual(['size']);
  });

  it("REQ-752: checks read the org's total through the cache, and only an admitted write reports its bytes", async () => {
    const s = storage({ storage_bytes: 1_000 }, 600);
    const g = gate();
    const added: StorageAdded[] = [];
    const admitted = (a: StorageAdded) => added.push(a);
    expect((await planAdmitsStorage(s.repos, s.adding(100), g, admitted)).ok).toBe(true);
    // The service counts the write in once it commits; the next check reads the cache.
    g.totals.add('org_a', 100);
    const refused = await planAdmitsStorage(s.repos, s.adding(301), g, admitted);
    expect(refused.ok ? null : refused.error.details?.[0]?.message).toBe('700 of 1000 used');
    expect(added).toEqual([{ orgId: 'org_a', bytes: 100 }]);
    expect(s.reads).toEqual(['size', 'storage', 'size']);
  });

  it('REQ-752: only the storage read timing out becomes 503 database_busy with Retry-After 30', () => {
    const busy = storageBusy(new OrgUsageTimeoutError(5_000));
    if (busy.ok) throw new Error('expected a failure');
    const http = toErrorResult(busy.error);
    expect(http.status).toBe(503);
    expect(http.headers?.['retry-after']).toBe('30');
    expect(ErrorBody.parse(http.body).error.code).toBe('database_busy');
    const other = new Error('boom');
    expect(() => storageBusy(other)).toThrow(other);
  });
});
