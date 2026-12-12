import { sql, type Kysely } from 'kysely';
import { DomainError, isJsonObject } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import { RepositoryError } from '../errors.js';
import { toSafeInt } from './lease-guard.js';
import type { WorkspaceScope } from './tenancy.js';

/** One ended `ai` step of a run in the window (REQ-376). */
export interface AiHealthStep {
  readonly nodeId: string;
  readonly status: 'succeeded' | 'failed';
  /** `error.code` of a failed step; null when it recorded none, or the step succeeded. */
  readonly errorCode: string | null;
  /** Its attempts hold a second `ai_call`: the repair call ran. */
  readonly repaired: boolean;
  /** Prompt plus completion; null when the step recorded neither. */
  readonly tokens: number | null;
  /** Succeeded steps only: the asked-for output fields the output holds; null otherwise. */
  readonly fields: Readonly<Record<string, unknown>> | null;
}

export interface AiHealthRead {
  /** The window's start by the database clock, which also stamps `created_at`. */
  readonly since: Date;
  readonly runsRead: number;
  /** More runs than the cap were created in the window. */
  readonly capped: boolean;
  readonly steps: readonly AiHealthStep[];
}

export interface AiHealthRepository {
  /**
   * The newest `runCap` runs of a workflow created in the last `days` days, and their ended `ai`
   * steps, in one statement so the counts share a snapshot.
   */
  read(
    workflowId: string,
    days: number,
    fields: readonly string[],
    runCap: number,
  ): Promise<AiHealthRead>;
}

/** Step `s` holds a second `ai_call`: the repair call ran. Attempts that aren't a list hold none. */
export const REPAIRED = sql<boolean>`EXISTS (
  SELECT 1 FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(s.attempts) = 'array' THEN s.attempts ELSE '[]'::jsonb END
  ) a
  WHERE a ->> 'kind' = 'ai_call' AND a ->> 'call' = '2')`;

export function createAiHealthRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): AiHealthRepository {
  const ws = scope?.workspaceId;
  return {
    async read(workflowId, days, fields, runCap) {
      if (!Number.isSafeInteger(runCap) || runCap < 1)
        throw new DomainError('invalid_argument', 'runCap must be a positive integer');
      if (!Number.isSafeInteger(days) || days < 1)
        throw new DomainError('invalid_argument', 'days must be a positive integer');
      // Turning read-only is allowed mid-transaction; after this nothing in it can write (D-309).
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const runsInWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`r.workspace_id = ${ws}`;
      const stepsInWs =
        ws === undefined ? sql<boolean>`true` : sql<boolean>`s.workspace_id = ${ws}`;
      // One run past the cap tells whether the window held more, and the scan stops there: the
      // planner walks runs (workflow_id, created_at, id) for a quiet or mid-size workflow, or
      // (created_at, id) filtered by workflow for a busy one. The window starts by the database clock, the one
      // that stamps created_at; the bound repeats b's expression rather than reading b, because the
      // planner can estimate now() but not a subquery, and misjudged mid-size workflows (D-2911).
      // The LEFT JOINs keep runs with no ai step, so runs_read counts them.
      const rows = await sql<{
        since: Date;
        rn: string | null;
        node_id: string | null;
        status: string | null;
        error_code: string | null;
        repaired: boolean | null;
        tokens_prompt: number | null;
        tokens_completion: number | null;
        fields: unknown;
      }>`
        WITH b AS (SELECT now() - make_interval(days => ${days}) AS since),
        w AS (
          SELECT r.id, row_number() OVER (ORDER BY r.created_at DESC, r.id DESC) AS rn
          FROM runs r
          WHERE r.workflow_id = ${workflowId} AND r.created_at >= now() - make_interval(days => ${days})
            AND ${runsInWs}
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT ${runCap + 1})
        SELECT b.since, w.rn, s.node_id, s.status, s.error ->> 'code' AS error_code,
               ${REPAIRED} AS repaired,
               s.tokens_prompt, s.tokens_completion,
               CASE WHEN s.status = 'succeeded' AND jsonb_typeof(s.output) = 'object' THEN (
                 SELECT coalesce(jsonb_object_agg(k, s.output -> k), '{}'::jsonb)
                 FROM unnest(${[...fields]}::text[]) k WHERE s.output ? k) END AS fields
        FROM b
        LEFT JOIN w ON true
        LEFT JOIN steps s ON s.run_id = w.id AND ${stepsInWs}
          AND s.node_type = 'ai' AND s.status IN ('succeeded', 'failed')
        ORDER BY w.rn, s.step_seq`.execute(db);

      const since = rows.rows[0]?.since;
      if (since === undefined)
        throw new RepositoryError('unexpected_row', 'ai health read no window');
      const runs = new Set<number>();
      let capped = false;
      const steps: AiHealthStep[] = [];
      for (const r of rows.rows) {
        if (r.rn === null) continue;
        const rn = toSafeInt(r.rn, 'rn');
        if (rn > runCap) {
          capped = true;
          continue;
        }
        runs.add(rn);
        if (r.node_id === null) continue;
        if (r.status !== 'succeeded' && r.status !== 'failed')
          throw new RepositoryError('unexpected_row', `ai step status ${String(r.status)}`);
        const tokens =
          r.tokens_prompt === null && r.tokens_completion === null
            ? null
            : (r.tokens_prompt ?? 0) + (r.tokens_completion ?? 0);
        steps.push({
          nodeId: r.node_id,
          status: r.status,
          errorCode: r.status === 'failed' ? r.error_code : null,
          repaired: r.repaired === true,
          tokens,
          fields: isJsonObject(r.fields) ? r.fields : null,
        });
      }
      return { since, runsRead: runs.size, capped, steps };
    },
  };
}
