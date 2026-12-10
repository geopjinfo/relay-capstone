import { usageLevel } from '@relay/contract';
import type {
  OrgPlanRepository,
  OrgUsageTimeoutError,
  PlanUsageMetric,
  PlanUsageRepository,
} from '@relay/db';
import {
  DatabaseFailureError,
  parsePlanLimits,
  type PlanLimitKey,
  type PlanLimits,
} from '@relay/engine';
import type { OrgStorageTotals } from '../lib/org-storage-totals.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result, type ServiceFailure } from './result.js';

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
  readonly plans?: Pick<OrgPlanRepository, 'orgLimits'>;
  readonly planUsage?: Pick<PlanUsageRepository, 'storage'>;
}

/** Multi mode's storage check: the process's cached org totals and where refusals are logged. */
export interface StorageGate {
  readonly log: Logger;
  readonly totals: OrgStorageTotals;
}

/** What an admitted write adds to its org's storage, counted in the cache once it commits. */
export interface StorageAdded {
  readonly orgId: string;
  /** Negative: the write shrank storage, so the cached total is dropped rather than added to. */
  readonly bytes: number;
}

/**
 * Runs a checked write and, once it has committed, adds what it was admitted for to the org's
 * cached total, so back-to-back writes can't pass the limit within the cache's TTL (D-2322).
 */
export async function countingStorage<T>(
  gate: StorageGate | undefined,
  write: (admitted: (added: StorageAdded) => void) => Promise<Result<T>>,
): Promise<Result<T>> {
  // The last attempt's admission wins: a deadlock retry runs the check again.
  const pending: { added?: StorageAdded } = {};
  const res = await write((added) => {
    pending.added = added;
  });
  if (res.ok && gate !== undefined && pending.added !== undefined) {
    const { orgId, bytes } = pending.added;
    if (bytes < 0) gate.totals.invalidate(orgId);
    else gate.totals.add(orgId, bytes);
  }
  return res;
}

/**
 * The org whose cached storage total a delete should drop, or undefined when there is nothing to
 * drop: no gate (single mode) or no plan row, as nothing was cached then. Reads only the plan
 * row, in the caller's transaction.
 */
export async function storageOrgToDrop(
  repos: Pick<StorageRepositories, 'plans'>,
  gate: StorageGate | undefined,
): Promise<string | undefined> {
  if (gate === undefined) return undefined;
  if (repos.plans === undefined) throw new Error('the plan repositories are not wired');
  // Dropping an org that has no cached total is free, so the limits aren't parsed: a plan row
  // with malformed limits must not make a delete fail.
  const found = await repos.plans.orgLimits();
  return found === null ? undefined : found.orgId;
}

/** A busy storage read: the scan won't be quicker in a second, so this waits as the usage page does. */
const STORAGE_RETRY_SECONDS = 30;
// The storage read times out as the usage read does (OrgUsageTimeoutError), matched by its code.
const STORAGE_TIMEOUT: OrgUsageTimeoutError['code'] = 'org_usage_timeout';

/** A storage read that timed out, the one failure the org totals answer again for 30 s. */
export const isStorageTimeout = (err: unknown): boolean =>
  err instanceof DatabaseFailureError && err.code === STORAGE_TIMEOUT;

/**
 * `adding()` more bytes against the plan's `storage_bytes` (REQ-752 part four, D-2322): refused
 * when the org's stored bytes plus these would pass the limit, ok with a warning from 80% once
 * they count. No limit or no plan row sizes and reads nothing; a write that doesn't grow storage
 * (a smaller replacement) is never refused. The org's total comes from the gate's cache; a miss
 * scans under the usage read's timeout, which throws OrgUsageTimeoutError, and the caller turns
 * it into `storageBusy` once its transaction has rolled back. `admitted` hears the bytes a
 * passing write adds, for `countingStorage` to count in after the commit.
 */
export async function planAdmitsStorage(
  repos: StorageRepositories,
  adding: () => Promise<number>,
  gate: StorageGate,
  admitted?: (added: StorageAdded) => void,
): Promise<Result<PlanWarning | null>> {
  const { plans, planUsage } = repos;
  if (plans === undefined || planUsage === undefined) {
    throw new Error('the plan repositories are not wired');
  }
  const { log } = gate;
  const key = 'storage_bytes';
  // orgLimits rather than current(): one read gives the org the cache is keyed by.
  const found = await plans.orgLimits();
  if (found === null || found.limits === null) return ok(null);
  const max = strictLimits(found.limits)[key] ?? null;
  if (max === null) return ok(null);
  const bytes = await adding();
  if (bytes < 0) admitted?.({ orgId: found.orgId, bytes });
  if (bytes <= 0) return ok(null);
  const used = await gate.totals.used(found.orgId, () => planUsage.storage());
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
  admitted?.({ orgId: found.orgId, bytes });
  if (usageLevel(used + bytes, max) === 'ok') return ok(null);
  log.info({ plan_limit: key, used: used + bytes, limit: max }, 'plan limit at 80% or more');
  return ok({ limit: key, used: used + bytes, max });
}

/** As OrgPlanRepository.current(): a malformed plan throws, never reads as unlimited. */
function strictLimits(limits: unknown): PlanLimits {
  try {
    return parsePlanLimits(limits);
  } catch (err) {
    throw new Error('malformed plan limits for the storage check', { cause: err });
  }
}

/** The answer when the storage read ran past its timeout; anything else is thrown on. */
export function storageBusy<T>(err: unknown): Result<T> {
  if (!isStorageTimeout(err)) throw err;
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

/** Only what the org queue check reads, in the caller's transaction (REQ-743). */
export interface QueueRepositories {
  readonly plans?: Pick<OrgPlanRepository, 'current'>;
  readonly planUsage?: Partial<Pick<PlanUsageRepository, 'queuedUpTo'>>;
}

/**
 * Per-org admission (REQ-743, D-2023): a new run is refused with 429 org_queue_full while the
 * org already has its plan's `queued_jobs` runs waiting for a worker, across all its workspaces.
 * The count stops at the limit. It is a snapshot, as queue admission's is (REQ-261), so
 * concurrent triggers can overshoot by at most their own number. Null when admitted.
 */
export async function orgQueueAdmits(
  repos: QueueRepositories,
  log: Logger,
  retryAfterSeconds: number,
): Promise<ServiceFailure | null> {
  const queuedUpTo = repos.planUsage?.queuedUpTo;
  if (repos.plans === undefined || queuedUpTo === undefined) {
    throw new Error('the plan repositories are not wired');
  }
  const max = (await repos.plans.current())?.limits.queued_jobs ?? null;
  // Plan limits allow up to 2^53 - 1, but the count takes an int4 cap, and no org reaches 2^31
  // waiting runs: a larger limit is no cap in practice.
  if (max === null || max > 2_147_483_647) return null;
  const waiting = await queuedUpTo(max);
  if (waiting < max) return null;
  log.warn({ plan_limit: 'queued_jobs', limit: max }, 'trigger refused: org queue full');
  return {
    code: 'org_queue_full',
    message: `This organization's plan allows ${String(max)} runs waiting for a worker and ${String(max)} or more are waiting; retry after Retry-After seconds, or move to a larger plan`,
    details: [
      {
        code: 'org_queue_full',
        path: 'plan.limits.queued_jobs',
        message: `${String(max)} or more of ${String(max)} waiting`,
      },
    ],
    retryAfterSeconds,
  };
}
