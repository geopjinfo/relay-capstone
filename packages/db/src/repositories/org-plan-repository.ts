import { parsePlanLimits, type OrgPlan } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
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
        // The operator's override wins key by key, null included (REQ-780, D-2182).
        .select([
          'p.plan_key',
          sql`p.limits || coalesce(p.limits_override, '{}'::jsonb)`.as('limits'),
        ])
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      if (row === undefined) return null;
      // A malformed limits object throws here: a quota read as unlimited by mistake is worse.
      try {
        return { planKey: row.plan_key, limits: parsePlanLimits(row.limits) };
      } catch (err) {
        throw new Error(`malformed plan limits for the org of workspace ${scope.workspaceId}`, {
          cause: err,
        });
      }
    },
  };
}
