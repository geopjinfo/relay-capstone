import { parsePlanLimits, type OrgPlan } from '@relay/engine';
import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** The plan of the org that owns the scope's workspace (REQ-750). */
export interface OrgPlanRepository {
  /** Null when the org has no plan row; each enforcement point decides what that means. */
  current(): Promise<OrgPlan | null>;
  /**
   * The scope's org and its plan's raw limits (REQ-756), null limits with no plan row; null when
   * the workspace isn't visible. Unparsed, so a rate check can fall back on a malformed plan.
   */
  orgLimits(): Promise<{ readonly orgId: string; readonly limits: unknown } | null>;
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
    async orgLimits() {
      const row = await db
        .selectFrom('workspaces as w')
        .leftJoin('org_plans as p', 'p.org_id', 'w.org_id')
        .select(['w.org_id', 'p.limits'])
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      return row === undefined ? null : { orgId: row.org_id, limits: row.limits ?? null };
    },
  };
}
