import { parsePlanLimits, planLimitsSchema, type OrgPlan } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** The plan of the org that owns the scope's workspace (REQ-750). */
export interface OrgPlanRepository {
  /** Null when the org has no plan row; each enforcement point decides what that means. */
  current(): Promise<OrgPlan | null>;
  /**
   * Only the plan's `extension_nodes`, read as leniently as the run stamp (0143): null when the
   * org has no plan row, no list, or a list off its shape, so a bad key elsewhere can't block
   * a publish (REQ-765).
   */
  extensionNodes(): Promise<readonly string[] | null>;
}

export function createOrgPlanRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): OrgPlanRepository {
  const extensionList = planLimitsSchema.shape.extension_nodes;
  return {
    async extensionNodes() {
      const row = await db
        .selectFrom('org_plans as p')
        .innerJoin('workspaces as w', 'w.org_id', 'p.org_id')
        .select(sql`p.limits -> 'extension_nodes'`.as('list'))
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      const parsed = extensionList.safeParse(row?.list ?? null);
      return parsed.success ? parsed.data : null;
    },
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
  };
}
