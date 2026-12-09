import { sql, type Kysely } from 'kysely';
import { RepositoryError } from '../errors.js';
import type { Database } from '../schema/tables.js';
import type { AiBudgetScope } from './ai-budget-repository.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A full budget, as it stood when a simulation's call was refused. Amounts are digits. */
export interface SimulationShortfall {
  readonly scope: AiBudgetScope;
  /** '' for the workspace budget and for a run cap on every workflow. */
  readonly workflowId: string;
  readonly limitMicros: string;
  readonly spentMicros: string;
  readonly heldMicros: string;
}

/** One model call a live simulation made (REQ-338 part two), booked as `origin = 'simulation'`. */
export interface SimulationCall {
  readonly workflowId: string;
  /**
   * `run_sim_` and 32 lowercase hex digits: one per simulation, so a run cap applies to the
   * simulation as a whole. The ledger refuses a simulation row under any other id.
   */
  readonly simulationId: string;
  /** The call's place in the simulation, from 1. */
  readonly callNo: number;
  readonly nodeId: string;
  /** The route the step called; a route stands in for the model it asked for. */
  readonly route: string;
  readonly modelReturned: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export interface SimulationSpendRepository {
  /**
   * The first budget covering this simulation with no room left (spent and held this month, or
   * the simulation's own spend for a run cap, at or over the limit), widest first; null when
   * every one has room or none applies. A read only: nothing is held for the call.
   */
  fullBudget(workflowId: string, simulationId: string): Promise<SimulationShortfall | null>;
  /** Books one answered call, priced from `ai_prices` like a run's; true when added. */
  book(call: SimulationCall): Promise<boolean>;
}

const SCOPE_ORDER: Readonly<Record<AiBudgetScope, number>> = { workspace: 0, workflow: 1, run: 2 };

export function createSimulationSpendRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): SimulationSpendRepository {
  const ws = scope.workspaceId;
  return {
    async fullBudget(workflowId, simulationId) {
      // The same sums the worker's hold reads (REQ-417), each on its own index.
      const res = await sql<{
        scope: AiBudgetScope;
        workflow_id: string;
        limit_micros: string;
        spent: string;
        held: string;
      }>`
        WITH month AS (
          SELECT date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start
        ), spent AS (
          SELECT
            (SELECT coalesce(sum(cost_micros), 0) FROM ai_cost_ledger
             WHERE workspace_id = ${ws} AND created_at >= (SELECT start FROM month)) AS ws,
            (SELECT coalesce(sum(cost_micros), 0) FROM ai_cost_ledger
             WHERE workspace_id = ${ws} AND workflow_id = ${workflowId}
               AND created_at >= (SELECT start FROM month)) AS wf,
            (SELECT coalesce(sum(cost_micros), 0) FROM ai_cost_ledger
             WHERE run_id = ${simulationId}) AS run
        ), held AS (
          SELECT coalesce(sum(hold_micros), 0) AS ws,
                 coalesce(sum(hold_micros) FILTER (WHERE workflow_id = ${workflowId}), 0) AS wf
          FROM ai_budget_holds
          WHERE workspace_id = ${ws} AND expires_at > now()
        )
        SELECT b.scope, b.workflow_id, b.limit_micros::text,
          (CASE b.scope WHEN 'workspace' THEN s.ws WHEN 'workflow' THEN s.wf ELSE s.run END)::text
            AS spent,
          (CASE b.scope WHEN 'workspace' THEN h.ws WHEN 'workflow' THEN h.wf ELSE 0 END)::text
            AS held
        FROM ai_budgets b, spent s, held h
        WHERE b.workspace_id = ${ws}
          AND (b.scope = 'workspace'
               OR (b.scope = 'workflow' AND b.workflow_id = ${workflowId})
               OR (b.scope = 'run' AND b.workflow_id IN ('', ${workflowId})))`.execute(db);
      const full = res.rows
        .filter((b) => BigInt(b.spent) + BigInt(b.held) >= BigInt(b.limit_micros))
        // Named as the worker's hold names a shortfall: widest scope, a workflow's own cap first.
        .sort(
          (a, b) =>
            SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
            Number(b.workflow_id !== '') - Number(a.workflow_id !== ''),
        )[0];
      return full === undefined
        ? null
        : {
            scope: full.scope,
            workflowId: full.workflow_id,
            limitMicros: full.limit_micros,
            spentMicros: full.spent,
            heldMicros: full.held,
          };
    },

    async book(call) {
      if (!/^run_sim_[0-9a-f]{32}$/.test(call.simulationId)) {
        throw new RepositoryError('unexpected_row', `bad simulation id ${call.simulationId}`);
      }
      // Priced as a run's call is: the newest price in force for the model that answered, else
      // for the route, rounded up. The gateway's own charge isn't in its answer.
      const res = await sql`
        INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
          node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
          cost_source, price_id, origin)
        SELECT ${ws}, ${call.workflowId}, ${call.simulationId}, ${call.callNo}, 1, 1,
          ${call.nodeId}, ${call.route}, ${call.modelReturned}, ${call.promptTokens},
          ${call.completionTokens},
          CASE WHEN p.id IS NOT NULL THEN ceil(
            (${call.promptTokens}::numeric * p.input_per_million_micros
              + ${call.completionTokens}::numeric * p.output_per_million_micros) / 1000000
          )::bigint END,
          CASE WHEN p.id IS NOT NULL THEN 'price_table' ELSE 'unpriced' END,
          p.id,
          'simulation'
        FROM (SELECT 1) one
        LEFT JOIN LATERAL (
          SELECT ap.id, ap.input_per_million_micros, ap.output_per_million_micros
          FROM ai_prices ap
          WHERE ap.model IN (${call.modelReturned}, ${call.route}) AND ap.effective_from <= now()
          ORDER BY ap.model = ${call.modelReturned} DESC, ap.effective_from DESC
          LIMIT 1
        ) p ON true
        ON CONFLICT ON CONSTRAINT ai_cost_ledger_pkey DO NOTHING`.execute(db);
      return Number(res.numAffectedRows ?? 0n) === 1;
    },
  };
}
