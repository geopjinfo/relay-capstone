import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { sqlState } from '../errors.js';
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

/** A list row: the org and whether it has a support grant active now (REQ-781). */
export type OperatorOrgSummary = OperatorOrg & { readonly supportActive: boolean };

export type OperatorGrantState = 'active' | 'expired' | 'revoked';

/** One of the org's support grants (REQ-781): who granted it, when, and its state; no secret. */
export interface OperatorGrantHistoryItem {
  readonly id: string;
  readonly grantedBy: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  /** On the database clock, so it agrees with the list's badge and the active grant. */
  readonly state: OperatorGrantState;
}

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

const historyRow = z.object({
  grant_id: z.string(),
  granted_by: z.string(),
  created_at: z.date(),
  expires_at: z.date(),
  revoked_at: z.date().nullable(),
  state: z.enum(['active', 'expired', 'revoked']),
});

/**
 * A history row, or null for the one all-null row an org without grants yields. Any other null
 * fails the parse, so a grant never drops out of the history unseen.
 */
const toHistoryItem = (raw: unknown): OperatorGrantHistoryItem | null => {
  if (z.object({ grant_id: z.null() }).safeParse(raw).success) return null;
  const r = historyRow.parse(raw);
  return {
    id: r.grant_id,
    grantedBy: r.granted_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    state: r.state,
  };
};

/**
 * The platform operator's reads and changes across orgs (REQ-780). Every call goes through a
 * definer function, so the api role gains no read of any org's tenant data.
 */
export interface OperatorRepository {
  /**
   * Up to `limit` (1 to 201: a page and one more) orgs in id order, after `after` when given,
   * each marked when it has an active support grant. `since`: YYYY-MM-DD.
   */
  list(after: string | null, limit: number, since: string): Promise<readonly OperatorOrgSummary[]>;
  /** One org and its active support grant, read in one statement. */
  get(orgId: string, since: string): Promise<OperatorOrgDetail | null>;
  /**
   * The org's support grants newest first, after the grant `after` when given, `limit` clamped
   * to 1 to 101 (a page and one more); null for an unknown org, and `unknown_cursor` when `after`
   * names no grant of this org.
   */
  grantHistory(
    orgId: string,
    limit: number,
    after?: string | null,
  ): Promise<readonly OperatorGrantHistoryItem[] | null | 'unknown_cursor'>;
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
// relay_operator_grant_page's message for a cursor that names no grant of the org (0207).
const UNKNOWN_CURSOR = 'unknown support grant cursor';

function errorMessage(err: unknown): string | undefined {
  return err instanceof Error ? err.message : undefined;
}

export function createOperatorRepository(db: Kysely<Database>): OperatorRepository {
  return {
    async list(after, limit, since) {
      // The page's active grants come in the same statement, so a page stays one round trip.
      const res = await sql`
        WITH o AS MATERIALIZED (
          SELECT * FROM relay_operator_orgs(NULL, ${after}, ${limit}, ${day.parse(since)}::date)
        )
        SELECT o.*, a.org_id IS NOT NULL AS support_active
          FROM o
          LEFT JOIN relay_operator_grant_active(ARRAY(SELECT org_id FROM o)) a
            ON a.org_id = o.org_id
         ORDER BY o.org_id
      `.execute(db);
      return res.rows.map((raw) => ({
        ...toOrg(raw),
        supportActive: z.object({ support_active: z.boolean() }).parse(raw).support_active,
      }));
    },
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
    async grantHistory(orgId, limit, after = null) {
      // The org read tells an unknown org (no row) from one without grants (one null row), and
      // runs first, so an unknown org is unknown whatever the cursor.
      const res = await sql`
        SELECT h.* FROM relay_operator_orgs(${orgId}, NULL, 1, current_date) o
          LEFT JOIN LATERAL relay_operator_grant_page(o.org_id, ${after}::text, ${limit}::int) h
            ON true
         ORDER BY h.created_at DESC, h.grant_id DESC
      `
        .execute(db)
        .catch((err: unknown): 'unknown_cursor' => {
          // Only the function's own refusal of a cursor it can't place, on a page that sent one:
          // any other invalid_parameter_value is a real fault (#1246).
          if (after !== null && sqlState(err) === '22023' && errorMessage(err) === UNKNOWN_CURSOR)
            return 'unknown_cursor';
          throw err;
        });
      if (res === 'unknown_cursor') return res;
      if (res.rows.length === 0) return null;
      return res.rows.map(toHistoryItem).filter((g) => g !== null);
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
