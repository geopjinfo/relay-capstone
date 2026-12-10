import { parsePlanLimits, type OrgPlan } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** The plan of the org that owns the scope's workspace (REQ-750). */
export interface OrgPlanRepository {
  /** Null when the org has no plan row; each enforcement point decides what that means. */
  current(): Promise<OrgPlan | null>;
  /**
   * Whether the plan grants the operator's model key (REQ-754): only a JSON true does, so a
   * missing plan or a bad stored value refuses rather than throws, as the worker's read does.
   */
  operatorAiKey(): Promise<boolean>;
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

    async operatorAiKey() {
      const row = await db
        .selectFrom('org_plans as p')
        .innerJoin('workspaces as w', 'w.org_id', 'p.org_id')
        .select(sql<boolean>`p.limits -> 'operator_ai_key' = 'true'::jsonb`.as('granted'))
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      return row?.granted === true;
    },
  };
}

/**
 * Whether the org that owns a workspace may run tenant AI steps on the operator's key (REQ-754).
 * The worker can't read plans, so it asks an owner's function for this one answer.
 */
export interface OperatorAiKeyGrants {
  granted(workspaceId: string): Promise<boolean>;
}

export function createOperatorAiKeyGrants(db: Kysely<Database>): OperatorAiKeyGrants {
  return {
    async granted(workspaceId) {
      const res = await sql<{ granted: boolean }>`
        SELECT relay_org_operator_ai_key(${workspaceId}) AS granted`.execute(db);
      return res.rows[0]?.granted === true;
    },
  };
}
