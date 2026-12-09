import { parsePlanLimits, type OrgPlan } from '@relay/engine';
import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** The plan of the org that owns the scope's workspace (REQ-750). */
export interface OrgPlanRepository {
  /** Null when the org has no plan row; each enforcement point decides what that means. */
  current(): Promise<OrgPlan | null>;
}

export function createOrgPlanRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): OrgPlanRepository {
  return {
    async current() {
      const row = await db
        .selectFrom('org_plans as p')
        .innerJoin('workspaces as w', 'w.org_id', 'p.org_id')
        .select(['p.plan_key', 'p.limits'])
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      // A malformed limits object throws here: a quota read as unlimited by mistake is worse.
      return row === undefined
        ? null
        : { planKey: row.plan_key, limits: parsePlanLimits(row.limits) };
    },
  };
}
