import { planLimitsSchema, REQUEST_LIMIT_KEYS } from '@relay/engine';
import type {
  OperatorActiveGrant,
  OperatorActor,
  OperatorGrantHistoryItem,
  OperatorOrg,
  OperatorRepository,
} from '@relay/db';

export type { OperatorActor };
import type { OperatorOverride, SupportGrantState } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

export type Limits = Readonly<Record<string, number | null>>;

/** An org as the operator sees it, with its limits read for display (REQ-780). */
export interface OperatorOrgView {
  readonly org: OperatorOrg;
  /** The first day the usage counts, the start of the current UTC month. */
  readonly since: string;
  readonly planLimits: Limits | null;
  readonly limitsOverride: Limits | null;
  /** Plan then override, every key filled; null without a plan or when the stored plan is malformed. */
  readonly effectiveLimits: Limits | null;
}

/** One org with its active support grant, null when none is active (REQ-781). */
export interface OperatorOrgDetailView extends OperatorOrgView {
  readonly activeGrant: OperatorActiveGrant | null;
}

/** A list row: the org and whether it has a support grant active now (REQ-781). */
export interface OperatorOrgListView extends OperatorOrgView {
  readonly supportActive: boolean;
}

export interface OperatorPage {
  readonly orgs: readonly OperatorOrgListView[];
  readonly nextCursor: string | null;
}

/** One of the org's support grants with its state at the time of the read (REQ-781). */
export interface SupportGrantHistoryView extends OperatorGrantHistoryItem {
  readonly state: SupportGrantState;
}

/** A page of the org's grant history and the cursor for the next, null on the last page. */
export interface SupportGrantHistoryPage {
  readonly grants: readonly SupportGrantHistoryView[];
  readonly nextCursor: string | null;
}

export interface OperatorService {
  list(after: string | null, limit: number): Promise<Result<OperatorPage>>;
  get(orgId: string): Promise<Result<OperatorOrgDetailView>>;
  /** The org's support grants newest first, at most `limit` (1 to 100), after the grant `after`. */
  grantHistory(
    orgId: string,
    after: string | null,
    limit: number,
  ): Promise<Result<SupportGrantHistoryPage>>;
  setLimits(
    orgId: string,
    override: OperatorOverride | null,
    actor: OperatorActor,
    log: Logger,
  ): Promise<Result<OperatorOrgDetailView>>;
  /** Suspends with a reason, or unsuspends with null. */
  setSuspended(
    orgId: string,
    reason: string | null,
    actor: OperatorActor,
    log: Logger,
  ): Promise<Result<OperatorOrgDetailView>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A stored limits object for display: integer or null values only, anything else dropped. */
function limitsOf(v: unknown): Limits | null {
  if (!isRecord(v)) return null;
  const out: Record<string, number | null> = {};
  for (const [k, val] of Object.entries(v)) {
    if (val === null || (typeof val === 'number' && Number.isInteger(val))) out[k] = val;
  }
  return out;
}

/** The keys a request set, null included; a key left out stays with the plan. */
function setKeys(o: OperatorOverride): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

/** The first request limit (REQ-756) the plan's own schema refuses, or null when all pass. */
function badRequestLimit(o: OperatorOverride): string | null {
  for (const key of REQUEST_LIMIT_KEYS) {
    if (o[key] !== undefined && !planLimitsSchema.shape[key].safeParse(o[key]).success) return key;
  }
  return null;
}

const monthStart = (now: Date): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);

const NOT_FOUND = 'No such organization';

/**
 * The platform operator's org admin (REQ-780, D-2180). Reads and changes go through the
 * operator repository's definer functions; nothing here reads inside a workspace.
 */
export function createOperatorService(deps: {
  readonly repo: OperatorRepository;
  readonly now?: () => Date;
}): OperatorService {
  const now = deps.now ?? (() => new Date());
  const view = (org: OperatorOrg, since: string): OperatorOrgView => {
    const plan = isRecord(org.limits) ? org.limits : null;
    const override = isRecord(org.limitsOverride) ? org.limitsOverride : null;
    const merged =
      org.planKey === null || plan === null
        ? null
        : planLimitsSchema.safeParse({ ...plan, ...override });
    return {
      org,
      since,
      planLimits: limitsOf(plan),
      limitsOverride: limitsOf(override),
      // The plan schema also holds non-count keys (REQ-765's node list, REQ-754's flag).
      effectiveLimits: merged?.success === true ? limitsOf(merged.data) : null,
    };
  };
  const read = async (orgId: string): Promise<Result<OperatorOrgDetailView>> => {
    const since = monthStart(now());
    const org = await deps.repo.get(orgId, since);
    if (org === null) return fail('not_found', NOT_FOUND);
    const { activeGrant, ...rest } = org;
    return ok({ ...view(rest, since), activeGrant });
  };
  return {
    async list(after, limit) {
      const since = monthStart(now());
      // One more than asked, so the page knows whether another follows.
      const rows = await deps.repo.list(after, Math.min(limit, 200) + 1, since);
      const page = rows.slice(0, limit);
      const more = rows.length > limit;
      return ok({
        orgs: page.map(({ supportActive, ...o }) => ({ ...view(o, since), supportActive })),
        nextCursor: more ? (page.at(-1)?.orgId ?? null) : null,
      });
    },
    get: read,
    async grantHistory(orgId, after, limit) {
      // One more than asked, so the page knows whether another follows.
      const rows = await deps.repo.grantHistory(orgId, Math.min(limit, 100) + 1, after);
      if (rows === null) return fail('not_found', NOT_FOUND);
      if (rows === 'unknown_cursor') {
        return fail('invalid_request', 'cursor names no support grant of this organization');
      }
      const grants = rows.slice(0, limit);
      return ok({
        grants,
        nextCursor: rows.length > limit ? (grants.at(-1)?.id ?? null) : null,
      });
    },
    async setLimits(orgId, override, actor, log) {
      const bad = override === null ? null : badRequestLimit(override);
      if (bad !== null) {
        return fail('invalid_request', `${bad} must be null or a whole number from 1 to 1,000,000`);
      }
      const stored = override === null ? null : setKeys(override);
      const outcome = await deps.repo.setLimitsOverride(
        orgId,
        stored === null || Object.keys(stored).length === 0 ? null : stored,
        actor,
      );
      if (outcome === 'unknown_org') return fail('not_found', NOT_FOUND);
      if (outcome === 'no_plan') {
        return fail('invalid_request', 'This organization has no plan to override limits on');
      }
      if (outcome === 'set') {
        log.info({ org_id: orgId, operator_id: actor.userId }, 'operator set org limits override');
      }
      return read(orgId);
    },
    async setSuspended(orgId, reason, actor, log) {
      const outcome = await deps.repo.setSuspended(orgId, reason, actor);
      if (outcome === 'unknown_org') return fail('not_found', NOT_FOUND);
      if (outcome !== 'unchanged') {
        log.warn({ org_id: orgId, operator_id: actor.userId }, `operator ${outcome} org`);
      }
      return read(orgId);
    },
  };
}
