import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** The expiry sweep's decider name (REQ-287 part three): not a person's time to decide. */
const EXPIRY_DECIDER = 'approval-expiry';

/** A pending gate with its wait and the deadlines its pinned policy sets (REQ-489). */
export interface PendingGateSla {
  readonly approvalId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly nodeId: string;
  readonly openedAt: Date;
  readonly waitingSeconds: number;
  /** When the backup approvers may decide too; null when the pinned version doesn't escalate. */
  readonly escalatesAt: Date | null;
  /** When the expiry sweep rejects it; null when it waits for good. */
  readonly expiresAt: Date | null;
  /** The backup approvers once escalated, else empty. */
  readonly escalatedTo: readonly string[];
  /** Past escalation, or past expiry when the version doesn't escalate. */
  readonly overdue: boolean;
}

/** One workflow's time-to-decision over a window, and its gates waiting now (REQ-489). */
export interface WorkflowDecisionStats {
  readonly workflowId: string;
  /** Approved or rejected by someone in the window; expiries are counted apart. */
  readonly decided: number;
  readonly medianSeconds: number | null;
  readonly p95Seconds: number | null;
  readonly expired: number;
  readonly pending: number;
}

export interface ApprovalSlaRepository {
  /**
   * Pending gates oldest first, with the database's clock. `withPolicies` false leaves every
   * deadline null, as decisions then ignore policies too.
   */
  pending(
    limit: number,
    withPolicies: boolean,
  ): Promise<{ readonly at: Date; readonly gates: PendingGateSla[] }>;
  /** Per workflow with a decision in the last `days` days or a gate waiting now. */
  stats(days: number): Promise<WorkflowDecisionStats[]>;
}

const num = (v: string | number | null): number | null => (v === null ? null : Number(v));

/** Read-only approval timing for the inbox and the overview (REQ-489). Takes no locks. */
export function createApprovalSlaRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): ApprovalSlaRepository {
  const ws = scope.workspaceId;
  return {
    async pending(limit, withPolicies) {
      // The pin is the version decisions follow (pinnedFor): newest created no later than the run.
      const res = await sql<{
        id: string;
        run_id: string;
        workflow_id: string;
        node_id: string;
        created_at: Date;
        waiting: string;
        escalates_at: Date | null;
        expires_at: Date | null;
        escalation_user_ids: string[] | null;
        escalated: boolean;
        overdue: boolean;
      }>`
        SELECT d.*,
               coalesce(d.escalates_at <= now(), false) AS escalated,
               coalesce(coalesce(d.escalates_at, d.expires_at) <= now(), false) AS overdue
          FROM (
        SELECT a.id, a.run_id, r.workflow_id, a.node_id, a.created_at,
               greatest(0, floor(extract(epoch FROM now() - a.created_at)))::bigint AS waiting,
               a.created_at + make_interval(secs => pin.escalate_after_seconds) AS escalates_at,
               a.created_at + make_interval(secs => pin.expires_after_seconds) AS expires_at,
               pin.escalation_user_ids
          FROM approvals a
          JOIN runs r ON r.id = a.run_id
          LEFT JOIN LATERAL (
            SELECT p.escalate_after_seconds, p.expires_after_seconds, p.escalation_user_ids
              FROM approval_policies p
             WHERE ${withPolicies}
               AND p.workspace_id = ${ws}
               AND p.workflow_id = r.workflow_id
               AND p.node_id = a.node_id
               AND p.created_at <= r.created_at
             ORDER BY p.version DESC
             LIMIT 1
          ) pin ON true
         WHERE a.workspace_id = ${ws}
           AND a.status = 'pending'
         ORDER BY a.created_at, a.id
         LIMIT ${limit}
          ) d
         ORDER BY d.created_at, d.id`.execute(db);
      // now() is the transaction's start, so it is the same instant the rows were measured at. A gate
      // committed after that start can still be read at READ COMMITTED, hence the clamp on waiting.
      // Deadlines are compared in SQL so microseconds match the decision path (pastWait).
      const at = (await sql<{ at: Date }>`SELECT now() AS at`.execute(db)).rows[0]?.at;
      if (at === undefined) throw new Error('now() returned no row');
      return {
        at,
        gates: res.rows.map((r) => ({
          approvalId: r.id,
          runId: r.run_id,
          workflowId: r.workflow_id,
          nodeId: r.node_id,
          openedAt: r.created_at,
          waitingSeconds: Number(r.waiting),
          escalatesAt: r.escalates_at,
          expiresAt: r.expires_at,
          escalatedTo: r.escalated ? (r.escalation_user_ids ?? []) : [],
          overdue: r.overdue,
        })),
      };
    },

    async stats(days) {
      // Decisions use approvals_decided_idx (workspace_id, decided_at); pending the pending index.
      const res = await sql<{
        workflow_id: string;
        decided: string;
        median: number | null;
        p95: number | null;
        expired: string;
        pending: string;
      }>`
        WITH decided AS (
          SELECT r.workflow_id,
                 a.decided_by = ${EXPIRY_DECIDER} AS expired,
                 extract(epoch FROM a.decided_at - a.created_at) AS secs
            FROM approvals a
            JOIN runs r ON r.id = a.run_id
           WHERE a.workspace_id = ${ws}
             AND a.status IN ('approved', 'rejected')
             AND a.decided_at >= now() - make_interval(days => ${days})
        ), by_decided AS (
          SELECT workflow_id,
                 count(*) FILTER (WHERE NOT expired) AS decided,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) FILTER (WHERE NOT expired) AS median,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY secs) FILTER (WHERE NOT expired) AS p95,
                 count(*) FILTER (WHERE expired) AS expired
            FROM decided
           GROUP BY workflow_id
        ), by_pending AS (
          SELECT r.workflow_id, count(*) AS pending
            FROM approvals a
            JOIN runs r ON r.id = a.run_id
           WHERE a.workspace_id = ${ws}
             AND a.status = 'pending'
           GROUP BY r.workflow_id
        )
        SELECT coalesce(d.workflow_id, p.workflow_id) AS workflow_id,
               coalesce(d.decided, 0) AS decided, d.median, d.p95,
               coalesce(d.expired, 0) AS expired, coalesce(p.pending, 0) AS pending
          FROM by_decided d
          FULL JOIN by_pending p ON p.workflow_id = d.workflow_id
         ORDER BY 1`.execute(db);
      return res.rows.map((r) => ({
        workflowId: r.workflow_id,
        decided: Number(r.decided),
        medianSeconds: num(r.median),
        p95Seconds: num(r.p95),
        expired: Number(r.expired),
        pending: Number(r.pending),
      }));
    },
  };
}
