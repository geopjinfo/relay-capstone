import { sql, type Kysely } from 'kysely';
import { boundedName } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** Where a call on the operator's key outside a run step came from (REQ-754 part two). */
export type OperatorUsageOrigin = 'eval' | 'embedding' | 'compile';

/** One call (or one batch of calls) on the operator's key that the org's plan granted. */
export interface OperatorUsage {
  readonly origin: OperatorUsageOrigin;
  /** The eval run, knowledge base or request it was for. */
  readonly ref: string;
  /** The model that answered. */
  readonly model: string;
  /** The model asked for, priced when the one that answered has no price. */
  readonly modelRequested?: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /**
   * What it cost when the caller already knows (a provider's charge, an eval case's price); null
   * when nothing priced it. Left out, it is priced from `ai_prices` by model, as a run's call is.
   */
  readonly costMicros?: bigint | null;
}

/** Multi-mode spend on the operator's key outside runs, metered with the ledger's (D-2236). */
export interface OperatorUsageRepository {
  book(usage: OperatorUsage): Promise<void>;
}

export function createOperatorUsageRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): OperatorUsageRepository {
  return {
    async book(u) {
      const given = u.costMicros === undefined ? null : u.costMicros;
      const model = boundedName(u.model, u.modelRequested ?? '');
      const requested = boundedName(u.modelRequested ?? model, model);
      // The newest price in force for the model, rounded up, as the ledger prices a run's call.
      await sql`
        INSERT INTO ai_operator_usage (workspace_id, origin, ref, model, prompt_tokens,
          completion_tokens, cost_micros)
        SELECT ${scope.workspaceId}, ${u.origin}, ${boundedName(u.ref, u.origin)}, ${model},
          ${u.promptTokens}, ${u.completionTokens},
          CASE WHEN ${u.costMicros === undefined} THEN ceil(
            (${u.promptTokens}::numeric * p.input_per_million_micros
              + ${u.completionTokens}::numeric * p.output_per_million_micros) / 1000000
          )::bigint ELSE ${given === null ? null : given.toString()}::bigint END
        FROM (SELECT 1) one
        LEFT JOIN LATERAL (
          SELECT ap.input_per_million_micros, ap.output_per_million_micros
          FROM ai_prices ap
          WHERE ap.model IN (${model}, ${requested}) AND ap.effective_from <= now()
          ORDER BY ap.model = ${model} DESC, ap.effective_from DESC
          LIMIT 1
        ) p ON true`.execute(db);
    },
  };
}
