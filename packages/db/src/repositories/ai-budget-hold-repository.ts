import { sql, type Kysely } from 'kysely';
import type { Lease } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import type { Database } from '../schema/tables.js';
import type { AiBudgetScope } from './ai-budget-repository.js';
import { leaseHeld, requireLease } from './lease-guard.js';

/** What one ai step attempt can spend at most, in tokens, priced at the model it asks for. */
export interface HoldRequest {
  readonly stepSeq: number;
  readonly attempt: number;
  readonly model: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** How long the hold counts if nothing drops it: a crash or a lost lease. */
  readonly ttlMs: number;
}

/** The budget that has no room, as it stood when the hold was refused. Amounts are digits. */
export interface BudgetShortfall {
  readonly scope: AiBudgetScope;
  /** '' for the workspace budget and for a run cap on every workflow. */
  readonly workflowId: string;
  readonly limitMicros: string;
  readonly spentMicros: string;
  readonly heldMicros: string;
  readonly holdMicros: string;
}

export type HoldOutcome =
  | { readonly kind: 'held'; readonly holdMicros: string }
  | ({ readonly kind: 'exceeded' } & BudgetShortfall);

export interface AiBudgetHoldRepository {
  /**
   * Inside a fenced transaction: holds the attempt's most expensive outcome against every budget
   * it spends inside, or refuses naming the first that has no room. Holds in one workspace are
   * taken one at a time, so two workers can't both fit into the last of a budget.
   */
  hold(lease: Lease, req: HoldRequest): Promise<HoldOutcome>;
  /** Drops the attempt's hold, in the checkpoint that books what it really cost. */
  release(lease: Lease, stepSeq: number, attempt: number): Promise<void>;
}

const SCOPE_ORDER: Readonly<Record<AiBudgetScope, number>> = { workspace: 0, workflow: 1, run: 2 };

export function createAiBudgetHoldRepository(db: Kysely<Database>): AiBudgetHoldRepository {
  return {
    async hold(lease, req) {
      const run = await sql<{ workspace_id: string; workflow_id: string }>`
        SELECT workspace_id, workflow_id FROM runs
        WHERE id = ${lease.runId} AND ${leaseHeld(lease)}`.execute(db);
      const row = run.rows[0];
      if (row === undefined) {
        await requireLease(db, lease);
        throw new RepositoryError('unexpected_row', `run ${lease.runId} has no row`);
      }
      const ws = row.workspace_id;
      const wf = row.workflow_id;
      // A workspace with no budget holds nothing and waits for no one.
      const any = await db
        .selectFrom('ai_budgets')
        .select('scope')
        .where('workspace_id', '=', ws)
        .limit(1)
        .executeTakeFirst();
      if (any === undefined) return { kind: 'held', holdMicros: '0' };
      // Its own key, never the api's budget-change lock: this transaction already holds the job
      // row, and the api's change transaction must stay free of any run lock (D-1352).
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.ai_budget_holds:${ws}`}, 0))`.execute(
        db,
      );
      await sql`
        DELETE FROM ai_budget_holds
        WHERE workspace_id = ${ws} AND expires_at <= now() AND ${leaseHeld(lease)}`.execute(db);
      // Each sum is read once, on its own index: the workspace and workflow sums over this UTC
      // month by (workspace_id[, workflow_id], created_at), the run's by the ledger key. Held is
      // every live hold in the same scope but this attempt's own, which a retry replaces.
      const res = await sql<{
        scope: AiBudgetScope;
        workflow_id: string;
        limit_micros: string;
        spent: string;
        held: string;
        hold: string;
      }>`
        WITH month AS (
          SELECT date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start
        ), spent AS (
          SELECT
            (SELECT coalesce(sum(cost_micros), 0) FROM ai_cost_ledger
             WHERE workspace_id = ${ws} AND created_at >= (SELECT start FROM month)) AS ws,
            (SELECT coalesce(sum(cost_micros), 0) FROM ai_cost_ledger
             WHERE workspace_id = ${ws} AND workflow_id = ${wf}
               AND created_at >= (SELECT start FROM month)) AS wf,
            (SELECT coalesce(sum(cost_micros), 0) FROM ai_cost_ledger
             WHERE run_id = ${lease.runId}) AS run
        ), others AS (
          SELECT workflow_id, run_id, hold_micros FROM ai_budget_holds
          WHERE workspace_id = ${ws}
            AND NOT (run_id = ${lease.runId} AND step_seq = ${req.stepSeq}
                     AND attempt = ${req.attempt})
        ), held AS (
          SELECT coalesce(sum(hold_micros), 0) AS ws,
                 coalesce(sum(hold_micros) FILTER (WHERE workflow_id = ${wf}), 0) AS wf,
                 coalesce(sum(hold_micros) FILTER (WHERE run_id = ${lease.runId}), 0) AS run
          FROM others
        ), price AS (
          SELECT ceil((${req.promptTokens}::numeric * input_per_million_micros
                       + ${req.completionTokens}::numeric * output_per_million_micros) / 1000000
                 )::bigint AS micros
          FROM ai_prices
          WHERE model = ${req.model} AND effective_from <= now()
          ORDER BY effective_from DESC
          LIMIT 1
        )
        SELECT b.scope, b.workflow_id, b.limit_micros::text,
          (CASE b.scope WHEN 'workspace' THEN s.ws WHEN 'workflow' THEN s.wf ELSE s.run END)::text
            AS spent,
          (CASE b.scope WHEN 'workspace' THEN h.ws WHEN 'workflow' THEN h.wf ELSE h.run END)::text
            AS held,
          coalesce((SELECT micros FROM price), 0)::text AS hold
        FROM ai_budgets b, spent s, held h
        WHERE b.workspace_id = ${ws}
          AND (b.scope = 'workspace'
               OR (b.scope = 'workflow' AND b.workflow_id = ${wf})
               OR (b.scope = 'run' AND b.workflow_id IN ('', ${wf})))`.execute(db);
      const first = res.rows[0];
      // None of the workspace's budgets covers this run, so there is nothing to hold against.
      if (first === undefined) return { kind: 'held', holdMicros: '0' };
      const hold = first.hold;
      const short = res.rows
        .filter((b) => {
          // A spent budget stops even a call with no price: it can't be shown to fit.
          const need = BigInt(hold) > 0n ? BigInt(hold) : 1n;
          return BigInt(b.spent) + BigInt(b.held) + need > BigInt(b.limit_micros);
        })
        .sort(
          (a, b) =>
            SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
            Number(b.workflow_id !== '') - Number(a.workflow_id !== ''),
        )[0];
      if (short !== undefined) {
        return {
          kind: 'exceeded',
          scope: short.scope,
          workflowId: short.workflow_id,
          limitMicros: short.limit_micros,
          spentMicros: short.spent,
          heldMicros: short.held,
          holdMicros: hold,
        };
      }
      const put = await sql`
        INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id,
          hold_micros, expires_at)
        SELECT ${lease.runId}, ${req.stepSeq}, ${req.attempt}, ${ws}, ${wf}, ${hold}::bigint,
          now() + make_interval(secs => ${req.ttlMs}::double precision / 1000)
        WHERE ${leaseHeld(lease)}
        ON CONFLICT (run_id, step_seq, attempt) DO UPDATE
        SET hold_micros = EXCLUDED.hold_micros, expires_at = EXCLUDED.expires_at`.execute(db);
      if (Number(put.numAffectedRows ?? 0n) === 0) await requireLease(db, lease);
      return { kind: 'held', holdMicros: hold };
    },

    async release(lease, stepSeq, attempt) {
      await sql`
        DELETE FROM ai_budget_holds
        WHERE run_id = ${lease.runId} AND step_seq = ${stepSeq} AND attempt = ${attempt}
          AND ${leaseHeld(lease)}`.execute(db);
    },
  };
}
