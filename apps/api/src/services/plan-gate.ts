import { usageLevel } from '@relay/contract';
import type { OrgPlanRepository, PlanUsageMetric, PlanUsageRepository } from '@relay/db';
import type { PlanLimitKey } from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

/** Sent on a success that leaves the org at 80% or more of a plan limit (REQ-752, D-2184). */
export const PLAN_WARNING_HEADER = 'relay-plan-warning';

const LIMIT_KEY = {
  runs: 'runs_per_month',
  workflows: 'workflows',
  members: 'members',
  workspaces: 'workspaces',
} as const satisfies Record<PlanUsageMetric, PlanLimitKey>;

const NOUN: Record<PlanUsageMetric, string> = {
  runs: 'runs per month',
  workflows: 'workflows',
  members: 'members',
  workspaces: 'workspaces',
};

/** Only what a plan check reads, in the caller's transaction. */
export interface PlanRepositories {
  readonly plans?: Pick<OrgPlanRepository, 'current'>;
  readonly planUsage?: Pick<PlanUsageRepository, 'used'>;
}

/** The org's use once the admitted run or the created row counts, from 80% of its limit. */
export interface PlanWarning {
  readonly limit: PlanLimitKey;
  readonly used: number;
  readonly max: number;
}

export function planWarningHeader(w: PlanWarning): Record<string, string> {
  return {
    [PLAN_WARNING_HEADER]: `${w.limit}; used=${String(w.used)}; limit=${String(w.max)}`,
  };
}

/**
 * One more of `metric` against the plan of the transaction's org (REQ-752, D-2183): refused at
 * 100% of the limit, ok with a warning from 80% once it counts, ok alone with no limit. An org
 * with no plan row has no limits, as with retention (REQ-753). The count is a snapshot, so
 * concurrent callers can overshoot by at most their own number, as with queue admission.
 */
export async function planAdmits(
  repos: PlanRepositories,
  metric: PlanUsageMetric,
  log: Logger,
  /** True when the one being added already counts (a member joining another workspace). */
  alreadyCounted?: () => Promise<boolean>,
): Promise<Result<PlanWarning | null>> {
  if (repos.plans === undefined || repos.planUsage === undefined) {
    throw new Error('the plan repositories are not wired');
  }
  const key = LIMIT_KEY[metric];
  const max = (await repos.plans.current())?.limits[key] ?? null;
  // No limit, no count: the unlimited plan costs one read.
  if (max === null) return ok(null);
  // Someone already counted changes no use, so neither a refusal nor a warning applies.
  if (alreadyCounted !== undefined && (await alreadyCounted())) return ok(null);
  const used = await repos.planUsage.used(metric);
  if (usageLevel(used, max) === 'over') {
    log.warn({ plan_limit: key, used, limit: max }, 'refused: plan limit reached');
    const unit = NOUN[metric];
    // Nothing can be deleted to get under a workflows or workspaces limit (no delete route, and
    // archived workspaces still count), so only a plan helps; a member can be removed.
    const after =
      metric === 'runs'
        ? 'new runs start again next UTC month, or sooner on a larger plan'
        : metric === 'members'
          ? 'remove a member or move to a larger plan to add more'
          : 'move to a larger plan to add more';
    return fail(
      'plan_limit_reached',
      `This organization's plan allows ${String(max)} ${unit} and ${String(used)} are used; ${after}`,
      [
        {
          code: 'plan_limit_reached',
          path: `plan.limits.${key}`,
          message: `${String(used)} of ${String(max)} used`,
        },
      ],
    );
  }
  if (usageLevel(used + 1, max) === 'ok') return ok(null);
  log.info({ plan_limit: key, used: used + 1, limit: max }, 'plan limit at 80% or more');
  return ok({ limit: key, used: used + 1, max });
}
