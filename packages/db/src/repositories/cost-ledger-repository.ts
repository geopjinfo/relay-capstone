import { sql, type Kysely } from 'kysely';
import type { Lease } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import { leaseHeld, requireLease } from './lease-guard.js';

/** One model call an AI step made, as the worker read it from the attempt (REQ-281). */
export interface LedgerCall {
  readonly stepSeq: number;
  readonly attempt: number;
  /** 1 for the first call, 2 for the repair call. */
  readonly callNo: number;
  readonly nodeId: string;
  readonly modelRequested: string;
  readonly modelReturned: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** What the provider or gateway said the call cost; null prices it from `ai_prices`. */
  readonly providerCostMicros: bigint | null;
  /** The gateway answered from its exact-match cache (`x-prism-cache: hit`, REQ-422). */
  readonly cacheHit?: boolean;
  /** A multi-mode tenant call on the operator's model key (REQ-754); metered apart per org. */
  readonly operatorKey?: boolean;
}

export interface CostLedgerRepository {
  /**
   * Appends the calls inside the step's result checkpoint, after its fence. The run's workspace
   * and workflow come from the run row. A call already on the books is left as it was, so a
   * repeated checkpoint can't count it twice. Returns how many rows it added.
   */
  record(lease: Lease, calls: readonly LedgerCall[]): Promise<number>;
}

export function createCostLedgerRepository(db: Kysely<Database>): CostLedgerRepository {
  return {
    async record(lease, calls) {
      if (calls.length === 0) return 0;
      const rows = JSON.stringify(
        calls.map((c) => ({
          step_seq: c.stepSeq,
          attempt: c.attempt,
          call_no: c.callNo,
          node_id: c.nodeId,
          model_requested: c.modelRequested,
          model_returned: c.modelReturned,
          prompt_tokens: c.promptTokens,
          completion_tokens: c.completionTokens,
          // A string: JSON numbers lose digits past 2^53, and bigint has none to lose.
          provider_micros: c.providerCostMicros === null ? null : c.providerCostMicros.toString(),
          cache_hit: c.cacheHit === true,
          operator_key: c.operatorKey === true,
        })),
      );
      // The price in force now for the model that answered, else the one asked for. Rounded up,
      // as Prism-lite rounds, so a call never costs less than it used.
      const res = await sql`
        INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
          node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
          cost_source, price_id, cache_hit, operator_key)
        SELECT r.workspace_id, r.workflow_id, r.id, c.step_seq, c.attempt, c.call_no, c.node_id,
          c.model_requested, c.model_returned, c.prompt_tokens, c.completion_tokens,
          CASE
            WHEN c.provider_micros IS NOT NULL THEN c.provider_micros
            WHEN p.id IS NOT NULL THEN ceil(
              (c.prompt_tokens::numeric * p.input_per_million_micros
                + c.completion_tokens::numeric * p.output_per_million_micros) / 1000000
            )::bigint
          END,
          CASE
            WHEN c.provider_micros IS NOT NULL THEN 'provider'
            WHEN p.id IS NOT NULL THEN 'price_table'
            ELSE 'unpriced'
          END,
          CASE WHEN c.provider_micros IS NULL THEN p.id END,
          c.cache_hit, c.operator_key
        FROM runs r
        CROSS JOIN jsonb_to_recordset(${rows}::jsonb) AS c(step_seq integer, attempt integer,
          call_no integer, node_id text, model_requested text, model_returned text,
          prompt_tokens integer, completion_tokens integer, provider_micros bigint,
          cache_hit boolean, operator_key boolean)
        LEFT JOIN LATERAL (
          SELECT ap.id, ap.input_per_million_micros, ap.output_per_million_micros
          FROM ai_prices ap
          WHERE ap.model IN (c.model_returned, c.model_requested) AND ap.effective_from <= now()
          ORDER BY ap.model = c.model_returned DESC, ap.effective_from DESC
          LIMIT 1
        ) p ON true
        WHERE r.id = ${lease.runId} AND ${leaseHeld(lease)}
        ON CONFLICT ON CONSTRAINT ai_cost_ledger_pkey DO NOTHING`.execute(db);
      const added = Number(res.numAffectedRows ?? 0n);
      // Nothing added is either calls already recorded or a lost lease; only the second throws.
      if (added === 0) await requireLease(db, lease);
      return added;
    },
  };
}
