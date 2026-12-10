import { parsePlanLimits, planLimitsSchema, type OrgPlan } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';
import { ORG_USAGE_TIMEOUT_MS, rethrowUsageTimeout } from './org-usage-repository.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** The plan of the org that owns the scope's workspace (REQ-750). */
export interface OrgPlanRepository {
  /** Null when the org has no plan row; each enforcement point decides what that means. */
  current(): Promise<OrgPlan | null>;
  /**
   * Whether the plan grants the operator's model key (REQ-754): only a JSON true does, so a
   * missing plan or a bad stored value refuses rather than throws, as the worker's read does.
   */
  operatorAiKey(): Promise<boolean>;
  /**
   * The scope's org and its plan's raw limits (REQ-756) with the operator's override on top
   * (REQ-780), null limits with no plan row; null when the workspace isn't visible. Unparsed, so
   * a rate check can fall back on a malformed plan.
   */
  orgLimits(): Promise<{ readonly orgId: string; readonly limits: unknown } | null>;
  /**
   * Only the plan's `extension_nodes`, read as leniently as the run stamp (0154): null when the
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
    async orgLimits() {
      const row = await db
        .selectFrom('workspaces as w')
        .leftJoin('org_plans as p', 'p.org_id', 'w.org_id')
        // As current(): an override key wins, null included (D-2182); no plan row stays null.
        .select([
          'w.org_id',
          sql`p.limits || coalesce(p.limits_override, '{}'::jsonb)`.as('limits'),
        ])
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      return row === undefined ? null : { orgId: row.org_id, limits: row.limits ?? null };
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

/** What a plan check counts (REQ-752); each matches a key of the plan's limits. */
export const PLAN_USAGE_METRICS = ['runs', 'workflows', 'members', 'workspaces'] as const;
export type PlanUsageMetric = (typeof PLAN_USAGE_METRICS)[number];

/** The current use by the whole org of the transaction's workspace (REQ-752). */
export interface PlanUsageRepository {
  /** Runs this UTC month, or workflows, org members or workspaces right now. */
  used(metric: PlanUsageMetric): Promise<number>;
  /** Whether the user already counts as a member of the org, through any role in it. */
  memberCounted(userId: string): Promise<boolean>;
  /**
   * The org's stored bytes, the usage page's `storage_bytes` (D-2321). A scan of the org's
   * content, so it runs under the usage read's timeout and throws OrgUsageTimeoutError past it;
   * the transaction's own statement timeout is put back after it.
   */
  storage(): Promise<number>;
  /** A JSON value's size as a jsonb datum before compression: at least what a row stores. */
  jsonBytes(value: unknown): Promise<number>;
  /** The org's due ready jobs across its workspaces, counted up to `cap` (REQ-743). */
  queuedUpTo(cap: number): Promise<number>;
}

const bytesRow = z.object({ n: z.coerce.number().int().nonnegative() });

/**
 * Reads through an owner's function, since the api role sees only its own workspace's rows.
 * `counters`: the REQ-751 rollup is on, so days before yesterday come from its counters; off,
 * runs are counted live over the whole month, so a missing rollup never under-counts.
 * `timeoutMs` bounds the storage read (default ORG_USAGE_TIMEOUT_MS); tests shorten it.
 */
export function createPlanUsageRepository(
  db: Kysely<Database>,
  opts: { readonly counters: boolean; readonly timeoutMs?: number },
): PlanUsageRepository {
  const timeoutMs = opts.timeoutMs ?? ORG_USAGE_TIMEOUT_MS;
  return {
    async storage() {
      const prev = await sql`SELECT current_setting('statement_timeout') AS t`.execute(db);
      const restore = z.object({ t: z.string() }).parse(prev.rows[0]).t;
      await sql`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`.execute(db);
      const res = await sql`SELECT relay_plan_storage() AS n`
        .execute(db)
        .catch((err: unknown) => rethrowUsageTimeout(err, timeoutMs));
      // Only the scan is cut short; the write after it keeps the transaction's own timeout.
      await sql`SELECT set_config('statement_timeout', ${restore}, true)`.execute(db);
      return bytesRow.parse(res.rows[0]).n;
    },
    async jsonBytes(value) {
      const res = await sql`SELECT pg_column_size(${JSON.stringify(value)}::jsonb) AS n`.execute(
        db,
      );
      return bytesRow.parse(res.rows[0]).n;
    },
    async used(metric) {
      const res = await sql`SELECT relay_plan_usage(${metric}, ${opts.counters}) AS used`.execute(
        db,
      );
      // bigint comes back as text from pg; a count never passes 2^53.
      return z.object({ used: z.coerce.number().int().nonnegative() }).parse(res.rows[0]).used;
    },
    async memberCounted(userId) {
      const res = await sql`SELECT relay_plan_member_counted(${userId}) AS counted`.execute(db);
      return z.object({ counted: z.boolean() }).parse(res.rows[0]).counted;
    },
    async queuedUpTo(cap) {
      const res = await sql`SELECT relay_org_queued_jobs(${cap}) AS queued`.execute(db);
      return z.object({ queued: z.number().int().nonnegative() }).parse(res.rows[0]).queued;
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
