import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** What the platform operator sees of an org (REQ-780): metadata, plan, state and counts only. */
export interface OperatorOrg {
  readonly orgId: string;
  readonly name: string;
  readonly createdAt: Date;
  /** Null when the org has no plan row. */
  readonly planKey: string | null;
  /** The plan's stored limits object, unparsed: the service parses it, as the plan read does. */
  readonly limits: unknown;
  readonly limitsOverride: unknown;
  readonly suspendedAt: Date | null;
  readonly suspendedReason: string | null;
  readonly workspaces: number;
  readonly members: number;
  /** Summed from the daily counters (REQ-751) since the day asked for. */
  readonly usage: { readonly runs: number; readonly steps: number; readonly aiSpendMicros: number };
}

/** The org's active support grant (REQ-781) as the operator sees it: who granted it and when. */
export interface OperatorActiveGrant {
  readonly id: string;
  readonly grantedBy: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/** One org with its active support grant, null when none is active (REQ-781). */
export type OperatorOrgDetail = OperatorOrg & { readonly activeGrant: OperatorActiveGrant | null };

export type SetLimitsOutcome = 'unknown_org' | 'no_plan' | 'unchanged' | 'set';
export type SuspendOutcome = 'unknown_org' | 'unchanged' | 'suspended' | 'unsuspended';

/** Who made an operator change, for the org's audit rows. */
export interface OperatorActor {
  readonly userId: string;
  readonly channel: 'console' | 'api' | 'cli';
  readonly requestId: string | null;
}

const count = z.coerce.number().int().nonnegative();
const orgRow = z.object({
  org_id: z.string(),
  name: z.string(),
  created_at: z.date(),
  plan_key: z.string().nullable(),
  limits: z.unknown(),
  limits_override: z.unknown(),
  suspended_at: z.date().nullable(),
  suspended_reason: z.string().nullable(),
  workspaces: count,
  members: count,
  runs: count,
  steps: count,
  ai_spend_micros: count,
});

const toOrg = (raw: unknown): OperatorOrg => {
  const r = orgRow.parse(raw);
  return {
    orgId: r.org_id,
    name: r.name,
    createdAt: r.created_at,
    planKey: r.plan_key,
    limits: r.limits ?? null,
    limitsOverride: r.limits_override ?? null,
    suspendedAt: r.suspended_at,
    suspendedReason: r.suspended_reason,
    workspaces: r.workspaces,
    members: r.members,
    usage: { runs: r.runs, steps: r.steps, aiSpendMicros: r.ai_spend_micros },
  };
};

const grantRow = z.object({
  grant_id: z.string().nullable(),
  granted_by: z.string().nullable(),
  grant_created_at: z.date().nullable(),
  grant_expires_at: z.date().nullable(),
});

const toDetail = (raw: unknown): OperatorOrgDetail => {
  const g = grantRow.parse(raw);
  return {
    ...toOrg(raw),
    activeGrant:
      g.grant_id === null ||
      g.granted_by === null ||
      g.grant_created_at === null ||
      g.grant_expires_at === null
        ? null
        : {
            id: g.grant_id,
            grantedBy: g.granted_by,
            createdAt: g.grant_created_at,
            expiresAt: g.grant_expires_at,
          },
  };
};

/**
 * The platform operator's reads and changes across orgs (REQ-780). Every call goes through a
 * definer function, so the api role gains no read of any org's tenant data.
 */
export interface OperatorRepository {
  /** Up to `limit` (1 to 201: a page and one more) orgs in id order, after `after` when given. `since`: YYYY-MM-DD. */
  list(after: string | null, limit: number, since: string): Promise<readonly OperatorOrg[]>;
  /** One org and its active support grant, read in one statement. */
  get(orgId: string, since: string): Promise<OperatorOrgDetail | null>;
  /** Sets or, with null, clears the org's limits override; audited in the org when it changes. */
  setLimitsOverride(
    orgId: string,
    override: Readonly<Record<string, number | null>> | null,
    actor: OperatorActor,
  ): Promise<SetLimitsOutcome>;
  /** Suspends with a reason, or unsuspends with null; audited in the org when it changes. */
  setSuspended(orgId: string, reason: string | null, actor: OperatorActor): Promise<SuspendOutcome>;
}

const day = z.iso.date();

export function createOperatorRepository(db: Kysely<Database>): OperatorRepository {
  const orgs = async (orgId: string | null, after: string | null, limit: number, since: string) => {
    const res = await sql`
      SELECT * FROM relay_operator_orgs(${orgId}, ${after}, ${limit}, ${day.parse(since)}::date)
    `.execute(db);
    return res.rows.map(toOrg);
  };
  return {
    list: (after, limit, since) => orgs(null, after, limit, since),
    async get(orgId, since) {
      // One statement, so the grant and the org come from the same snapshot (REQ-781).
      const res = await sql`
        SELECT o.*, g.grant_id, g.granted_by, g.created_at AS grant_created_at,
               g.expires_at AS grant_expires_at
          FROM relay_operator_orgs(${orgId}, NULL, 1, ${day.parse(since)}::date) o
          LEFT JOIN LATERAL relay_operator_active_grant(o.org_id) g ON true
      `.execute(db);
      const row = res.rows[0];
      return row === undefined ? null : toDetail(row);
    },
    async setLimitsOverride(orgId, override, actor) {
      const res = await sql<{ outcome: SetLimitsOutcome }>`
        SELECT relay_operator_set_limits(${orgId},
          ${override === null ? null : JSON.stringify(override)}::jsonb,
          ${actor.userId}, ${actor.channel}, ${actor.requestId}) AS outcome`.execute(db);
      return z
        .object({ outcome: z.enum(['unknown_org', 'no_plan', 'unchanged', 'set']) })
        .parse(res.rows[0]).outcome;
    },
    async setSuspended(orgId, reason, actor) {
      const res = await sql<{ outcome: SuspendOutcome }>`
        SELECT relay_operator_suspend(${orgId}, ${reason !== null}, ${reason},
          ${actor.userId}, ${actor.channel}, ${actor.requestId}) AS outcome`.execute(db);
      return z
        .object({ outcome: z.enum(['unknown_org', 'unchanged', 'suspended', 'unsuspended']) })
        .parse(res.rows[0]).outcome;
    },
  };
}

/** The scope's org suspension, read at trigger time (REQ-780). */
export interface OrgSuspensionRepository {
  /** When the scope's org was suspended, or null when it isn't. */
  suspendedSince(): Promise<Date | null>;
}

export function createOrgSuspensionRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): OrgSuspensionRepository {
  return {
    async suspendedSince() {
      const row = await db
        .selectFrom('org_suspensions as s')
        .innerJoin('workspaces as w', 'w.org_id', 's.org_id')
        .select('s.suspended_at')
        .where('w.id', '=', scope.workspaceId)
        .executeTakeFirst();
      return row?.suspended_at ?? null;
    },
  };
}
