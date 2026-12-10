import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { UNLIMITED_PLAN, type PlanLimits } from '@relay/engine';
import { toErrorResult } from '../../../src/controllers/http-result.js';
import { planAdmits } from '../../../src/services/plan-gate.js';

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
          "This organization's plan allows 10 workflows and 10 are used; remove one or move to a larger plan",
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
});
