import { usageLevel } from '@relay/contract';
import type {
  OrgPlanRepository,
  OrgUsageTimeoutError,
  PlanUsageMetric,
  PlanUsageRepository,
} from '@relay/db';
import { DatabaseFailureError, type PlanLimitKey } from '@relay/engine';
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

/** Only what a storage check reads, in the caller's transaction. */
export interface StorageRepositories {
  readonly plans?: Pick<OrgPlanRepository, 'current'>;
  readonly planUsage?: Pick<PlanUsageRepository, 'storage'>;
}

/** A busy storage read: the scan won't be quicker in a second, so this waits as the usage page does. */
const STORAGE_RETRY_SECONDS = 30;
// The storage read times out as the usage read does (OrgUsageTimeoutError), matched by its code.
const STORAGE_TIMEOUT: OrgUsageTimeoutError['code'] = 'org_usage_timeout';

/**
 * `adding()` more bytes against the plan's `storage_bytes` (REQ-752 part four, D-2322): refused
 * when the org's stored bytes plus these would pass the limit, ok with a warning from 80% once
 * they count. No limit or no plan row sizes and reads nothing; a write that doesn't grow storage
 * (a smaller replacement) is never refused. The org's total is a scan under the usage read's
 * timeout, which throws OrgUsageTimeoutError; the caller turns it into `storageBusy` once its
 * transaction has rolled back.
 */
export async function planAdmitsStorage(
  repos: StorageRepositories,
  adding: () => Promise<number>,
  log: Logger,
): Promise<Result<PlanWarning | null>> {
  if (repos.plans === undefined || repos.planUsage === undefined) {
    throw new Error('the plan repositories are not wired');
  }
  const key = 'storage_bytes';
  const max = (await repos.plans.current())?.limits[key] ?? null;
  if (max === null) return ok(null);
  const bytes = await adding();
  if (bytes <= 0) return ok(null);
  const used = await repos.planUsage.storage();
  if (used + bytes > max) {
    log.warn({ plan_limit: key, used, adding: bytes, limit: max }, 'refused: plan limit reached');
    return fail(
      'plan_limit_reached',
      `This organization's plan allows ${String(max)} bytes of storage and ${String(used)} are used, and this would add ${String(bytes)}; delete knowledge-base documents or samples, or move to a larger plan, to store more`,
      [
        {
          code: 'plan_limit_reached',
          path: `plan.limits.${key}`,
          message: `${String(used)} of ${String(max)} used`,
        },
      ],
    );
  }
  if (usageLevel(used + bytes, max) === 'ok') return ok(null);
  log.info({ plan_limit: key, used: used + bytes, limit: max }, 'plan limit at 80% or more');
  return ok({ limit: key, used: used + bytes, max });
}

/** The answer when the storage read ran past its timeout; anything else is thrown on. */
export function storageBusy<T>(err: unknown): Result<T> {
  if (!(err instanceof DatabaseFailureError && err.code === STORAGE_TIMEOUT)) throw err;
  return {
    ok: false,
    error: {
      code: 'database_busy',
      message:
        "Measuring the organization's storage took too long; nothing was saved, try again shortly",
      retryAfterSeconds: STORAGE_RETRY_SECONDS,
    },
  };
}
