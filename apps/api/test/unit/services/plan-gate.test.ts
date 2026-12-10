import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { UNLIMITED_PLAN, type PlanLimits } from '@relay/engine';
import { toErrorResult } from '../../../src/controllers/http-result.js';
import { orgQueueAdmits, planAdmits } from '../../../src/services/plan-gate.js';

const log = pino({ level: 'silent' });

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
