import type {
  ErrorBody,
  OperatorActiveGrant,
  OperatorLimitsRequest,
  OperatorOrg,
  OperatorOrgDetail,
  OperatorOrgList,
  OperatorOrgListQuery,
} from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type {
  OperatorActor,
  OperatorOrgDetailView,
  OperatorOrgView,
  OperatorService,
} from '../services/operator-service.js';

export type { OperatorActor };
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** The platform operator's org admin (REQ-780). */
export interface OperatorController {
  list(query: OperatorOrgListQuery): Promise<HttpResult<OperatorOrgList | ErrorBody>>;
  get(orgId: string): Promise<HttpResult<OperatorOrgDetail | ErrorBody>>;
  setLimits(
    orgId: string,
    body: OperatorLimitsRequest,
    actor: OperatorActor,
    log: Logger,
  ): Promise<HttpResult<OperatorOrgDetail | ErrorBody>>;
  setSuspended(
    orgId: string,
    reason: string | null,
    actor: OperatorActor,
    log: Logger,
  ): Promise<HttpResult<OperatorOrgDetail | ErrorBody>>;
}

export function toOperatorOrg(v: OperatorOrgView): OperatorOrg {
  const o = v.org;
  return {
    id: o.orgId,
    name: o.name,
    created_at: o.createdAt.toISOString(),
    plan_key: o.planKey,
    plan_limits: v.planLimits,
    limits_override: v.limitsOverride,
    effective_limits: v.effectiveLimits,
    suspended: o.suspendedAt !== null,
    suspended_at: o.suspendedAt?.toISOString() ?? null,
    suspended_reason: o.suspendedReason,
    workspaces: o.workspaces,
    members: o.members,
    usage: {
      since: v.since,
      runs: o.usage.runs,
      steps: o.usage.steps,
      ai_spend_micros: o.usage.aiSpendMicros,
    },
  };
}

// Every grant is read-only access to the whole org (D-2193); the contract type pins the value.
const GRANT_SCOPE: OperatorActiveGrant['scope'] = 'org_read_only';

/** The detail adds the active grant: ids and times only, never a token or secret (REQ-781). */
export function toOperatorOrgDetail(v: OperatorOrgDetailView): OperatorOrgDetail {
  const g = v.activeGrant;
  return {
    ...toOperatorOrg(v),
    active_grant:
      g === null
        ? null
        : {
            id: g.id,
            granted_by: g.grantedBy,
            scope: GRANT_SCOPE,
            created_at: g.createdAt.toISOString(),
            expires_at: g.expiresAt.toISOString(),
          },
  };
}

export function createOperatorController(service: OperatorService): OperatorController {
  const one = (res: Awaited<ReturnType<OperatorService['get']>>) =>
    res.ok
      ? { status: SUCCESS_STATUS.getOperatorOrg, body: toOperatorOrgDetail(res.value) }
      : toErrorResult(res.error);
  return {
    async list(query) {
      const res = await service.list(query.cursor ?? null, query.limit);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listOperatorOrgs,
        body: { orgs: res.value.orgs.map(toOperatorOrg), next_cursor: res.value.nextCursor },
      };
    },
    async get(orgId) {
      return one(await service.get(orgId));
    },
    async setLimits(orgId, body, actor, log) {
      return one(await service.setLimits(orgId, body.limits, actor, log));
    },
    async setSuspended(orgId, reason, actor, log) {
      return one(await service.setSuspended(orgId, reason, actor, log));
    },
  };
}
