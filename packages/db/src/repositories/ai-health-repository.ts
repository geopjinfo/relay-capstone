import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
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
  readonly runsRead: number;
  /** More runs than the cap were created in the window. */
  readonly capped: boolean;
  readonly steps: readonly AiHealthStep[];
}

export interface AiHealthRepository {
  /**
   * The newest `runCap` runs of a workflow created at or after `since`, and their ended `ai`
   * steps, in one statement so the counts share a snapshot.
   */
  read(
    workflowId: string,
    since: Date,
    fields: readonly string[],
    runCap: number,
  ): Promise<AiHealthRead>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function createAiHealthRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): AiHealthRepository {
  const ws = scope?.workspaceId;
  return {
    async read(workflowId, since, fields, runCap) {
      if (!Number.isSafeInteger(runCap) || runCap < 1)
        throw new DomainError('invalid_argument', 'runCap must be a positive integer');
      const runsInWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`r.workspace_id = ${ws}`;
      const stepsInWs =
        ws === undefined ? sql<boolean>`true` : sql<boolean>`s.workspace_id = ${ws}`;
      // One run past the cap tells whether the window held more; runs_workflow_created_idx
      // serves the scan. The LEFT JOIN keeps runs with no ai step, so runs_read counts them.
      const rows = await sql<{
        rn: string;
        node_id: string | null;
        status: string | null;
        error_code: string | null;
        repaired: boolean | null;
        tokens_prompt: number | null;
        tokens_completion: number | null;
        fields: unknown;
      }>`
        WITH w AS (
          SELECT r.id, row_number() OVER (ORDER BY r.created_at DESC, r.id DESC) AS rn
          FROM runs r
          WHERE r.workflow_id = ${workflowId} AND r.created_at >= ${since} AND ${runsInWs}
          ORDER BY r.created_at DESC, r.id DESC
          LIMIT ${runCap + 1})
        SELECT w.rn, s.node_id, s.status, s.error ->> 'code' AS error_code,
               EXISTS (
                 SELECT 1 FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(s.attempts) = 'array' THEN s.attempts ELSE '[]'::jsonb END
                 ) a
                 WHERE a ->> 'kind' = 'ai_call' AND a ->> 'call' = '2') AS repaired,
               s.tokens_prompt, s.tokens_completion,
               CASE WHEN s.status = 'succeeded' AND jsonb_typeof(s.output) = 'object' THEN (
                 SELECT coalesce(jsonb_object_agg(k, s.output -> k), '{}'::jsonb)
                 FROM unnest(${[...fields]}::text[]) k WHERE s.output ? k) END AS fields
        FROM w
        LEFT JOIN steps s ON s.run_id = w.id AND ${stepsInWs}
          AND s.node_type = 'ai' AND s.status IN ('succeeded', 'failed')
        ORDER BY w.rn, s.step_seq`.execute(db);

      const runs = new Set<number>();
      let capped = false;
      const steps: AiHealthStep[] = [];
      for (const r of rows.rows) {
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
          fields: isRecord(r.fields) ? r.fields : null,
        });
      }
      return { runsRead: runs.size, capped, steps };
    },
  };
}
