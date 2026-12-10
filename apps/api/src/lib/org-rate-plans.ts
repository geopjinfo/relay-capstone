import { planLimitsSchema } from '@relay/engine';
import type { Cache } from '@relay/platform';

/** An org's request limits for one window in multi mode (REQ-756, D-2189). */
export interface OrgRateLimits {
  readonly orgId: string;
  /** The org bucket's limit: the operator's override, else the plan's `requests_per_window`, else the install default. */
  readonly requests: number;
  /** The per-key default (`api_key_requests_per_window`), override before plan; null when neither sets one. */
  readonly apiKeyRequests: number | null;
}

export interface OrgRatePlans {
  /** The request workspace's org and limits; null when the workspace can't be read. */
  current(): Promise<OrgRateLimits | null>;
}

export interface OrgRatePlansDeps {
  /** The request workspace's org and its stored limits with the operator's override merged over the plan, unparsed; null limits is no plan. */
  readonly read: () => Promise<{ readonly orgId: string; readonly limits: unknown } | null>;
  readonly workspaceId: () => string;
  /** `RELAY_RATE_ORG`. */
  readonly defaultRequests: number;
  readonly cache: Cache<Promise<OrgRateLimits | null>>;
  readonly log: { error(obj: object, msg: string): void };
}

/** How long a read plan is kept per workspace and process; the settings cache uses the same. */
export const ORG_RATE_PLAN_TTL_MS = 5_000;

/**
 * Reads the plan once per workspace every few seconds, not per request: the org bucket already
 * costs an upsert, and a plan changes rarely (REQ-780). A plan that doesn't parse is logged and
 * held to the operator's default, never read as unlimited (REQ-750), and the org stays served.
 */
export function createOrgRatePlans(deps: OrgRatePlansDeps): OrgRatePlans {
  const load = async (): Promise<OrgRateLimits | null> => {
    const found = await deps.read();
    if (found === null) return null;
    const parsed = planLimitsSchema.safeParse(found.limits ?? {});
    if (!parsed.success) {
      deps.log.error({ org_id: found.orgId }, 'malformed plan limits; using the default rate');
    }
    return {
      orgId: found.orgId,
      requests: parsed.data?.requests_per_window ?? deps.defaultRequests,
      apiKeyRequests: parsed.data?.api_key_requests_per_window ?? null,
    };
  };
  return {
    current() {
      const key = deps.workspaceId();
      const cached = deps.cache.get(key);
      if (cached !== undefined) return cached;
      // The in-flight read is shared; a failed one is dropped so the next request reads again.
      const read = load().catch((err: unknown) => {
        if (deps.cache.get(key) === read) deps.cache.invalidate(key);
        throw err;
      });
      deps.cache.put(key, read, ORG_RATE_PLAN_TTL_MS);
      return read;
    },
  };
}

/**
 * A key's limit in multi mode: the plan's per-key default stands in for the built-in default
 * only; an operator's `RELAY_RATE_API_KEY` or an org or workspace setting still wins.
 */
export function apiKeyLimit(
  setting: { readonly value: number; readonly source: string },
  plan: OrgRateLimits | null,
): number {
  if (setting.source !== 'default' || plan === null || plan.apiKeyRequests === null) {
    return setting.value;
  }
  return plan.apiKeyRequests;
}
