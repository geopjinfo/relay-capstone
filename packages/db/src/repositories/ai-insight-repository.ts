import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** Workflows in one insight read: the dearest this week, far past any real workspace's mix. */
export const MAX_INSIGHT_WORKFLOWS = 50;

/** The week the insights read (REQ-599): `from` to `to`, and the week before for comparison. */
export interface AiInsightWeekQuery {
  /** Start of the week, a UTC midnight as RFC 3339. */
  readonly from: string;
  /** End of the week, exclusive: `from` plus 7 days. */
  readonly to: string;
}

export interface AiInsightWorkflow {
  readonly workflowId: string;
  /** Micro-dollars as digits; unpriced calls count as nothing. */
  readonly weekMicros: string;
  readonly priorMicros: string;
  readonly calls: number;
  /** What calls after a step attempt's first cost this week: repair calls and later turns. */
  readonly repairMicros: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** The model that answered most of this week's calls, or null when it had none. */
  readonly topModel: string | null;
}

export interface AiInsightPrice {
  readonly model: string;
  readonly inputPerMillionMicros: string;
  readonly outputPerMillionMicros: string;
}

export interface AiInsightWeek {
  readonly weekMicros: string;
  readonly priorMicros: string;
  /** The dearest MAX_INSIGHT_WORKFLOWS this week, then by id; prior-week-only ones are left out. */
  readonly workflows: readonly AiInsightWorkflow[];
  /** The price in force at `to` of each model that answered a call this week, when it has one. */
  readonly prices: readonly AiInsightPrice[];
}

export interface AiInsightRepository {
  week(query: AiInsightWeekQuery): Promise<AiInsightWeek>;
}

const MIDNIGHT = /^(?!0000)\d{4}-\d{2}-\d{2}T00:00:00(\.0{1,6})?Z$/;
const WEEK_MS = 7 * 86_400_000;

const int = (v: string | null, what: string): number => {
  const n = Number(v ?? '0');
  if (!Number.isSafeInteger(n)) throw new Error(`${what} is past a safe integer`);
  return n;
};

/** Read-only ledger aggregates for the AI insights (REQ-599, D-1741). */
export function createAiInsightRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): AiInsightRepository {
  const ws = scope?.workspaceId;
  return {
    async week({ from, to }) {
      if (
        !MIDNIGHT.test(from) ||
        !MIDNIGHT.test(to) ||
        Date.parse(to) - Date.parse(from) !== WEEK_MS
      ) {
        throw new DomainError('invalid_argument', 'from and to must be UTC midnights 7 days apart');
      }
      const prior = new Date(Date.parse(from) - WEEK_MS).toISOString();
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;
      // One statement, so totals, workflows and prices share a snapshot. GROUPING marks the total.
      const rows = await sql<{
        total: number;
        workflow_id: string | null;
        week: string;
        prior: string;
        calls: string;
        repair: string;
        prompt: string;
        completion: string;
        top_model: string | null;
      }>`
        WITH l AS (
          SELECT workflow_id, model_returned, call_no, prompt_tokens, completion_tokens,
                 coalesce(cost_micros, 0) AS cost, created_at >= ${from}::timestamptz AS this_week
          FROM ai_cost_ledger
          WHERE created_at >= ${prior}::timestamptz AND created_at < ${to}::timestamptz AND ${inWs}
        ), g AS (
          SELECT GROUPING(workflow_id) AS total, workflow_id,
                 coalesce(sum(cost) FILTER (WHERE this_week), 0) AS week,
                 coalesce(sum(cost) FILTER (WHERE NOT this_week), 0) AS prior,
                 count(*) FILTER (WHERE this_week) AS calls,
                 coalesce(sum(cost) FILTER (WHERE this_week AND call_no > 1), 0) AS repair,
                 coalesce(sum(prompt_tokens) FILTER (WHERE this_week), 0) AS prompt,
                 coalesce(sum(completion_tokens) FILTER (WHERE this_week), 0) AS completion,
                 mode() WITHIN GROUP (ORDER BY model_returned COLLATE "C")
                   FILTER (WHERE this_week) AS top_model
          FROM l GROUP BY GROUPING SETS ((), (workflow_id))
        )
        SELECT total, workflow_id, week::text, prior::text, calls::text, repair::text,
               prompt::text, completion::text, top_model
        -- Order on g's numbers: the output columns are text and would sort as text.
        FROM g WHERE total = 1 OR calls > 0
        ORDER BY g.total DESC, g.week DESC, g.workflow_id COLLATE "C"
        LIMIT ${MAX_INSIGHT_WORKFLOWS + 1}`.execute(db);
      const prices = await sql<{ model: string; input: string; output: string }>`
        SELECT DISTINCT ON (p.model) p.model, p.input_per_million_micros::text AS input,
               p.output_per_million_micros::text AS output
        FROM ai_prices p
        WHERE p.effective_from <= ${to}::timestamptz AND p.model IN (
          SELECT DISTINCT model_returned FROM ai_cost_ledger
          WHERE created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz AND ${inWs})
        ORDER BY p.model, p.effective_from DESC`.execute(db);
      const [head, ...rest] = rows.rows;
      return {
        weekMicros: head?.week ?? '0',
        priorMicros: head?.prior ?? '0',
        workflows: rest.flatMap((r) =>
          r.workflow_id === null
            ? []
            : [
                {
                  workflowId: r.workflow_id,
                  weekMicros: r.week,
                  priorMicros: r.prior,
                  calls: int(r.calls, 'calls'),
                  repairMicros: r.repair,
                  promptTokens: int(r.prompt, 'prompt_tokens'),
                  completionTokens: int(r.completion, 'completion_tokens'),
                  topModel: r.top_model,
                },
              ],
        ),
        prices: prices.rows.map((p) => ({
          model: p.model,
          inputPerMillionMicros: p.input,
          outputPerMillionMicros: p.output,
        })),
      };
    },
  };
}
