import { sql, type Kysely } from 'kysely';
import { PRESENCE_FRESH_SECONDS } from '@relay/engine';
import type { Database, JobStateColumn } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';
import type { RecoveryContinuation, RunState, RunStatus } from './run-repository.js';

interface RecoveryChildInsert {
  source: RunState;
  childId: string;
  userId: string | null;
  currentNode: string;
  carried: number;
  requiredFeatures: string[];
  continuation: RecoveryContinuation | null;
  traceId: string;
  traceParent: string | null;
}

export interface RecoveryRepository {
  existing(sourceRunId: string): Promise<{ id: string; status: RunStatus | null } | null>;
  sourceJobState(sourceRunId: string): Promise<JobStateColumn | undefined>;
  workersMatch(ceilingFeature: string, requiredFeatures: string[]): Promise<boolean>;
  /**
   * What the source run needed when it was queued. A child runs on the source's pins, and a
   * pinned oauth2 version is known only from the types the source's insert read (REQ-466).
   */
  sourceFeatures(sourceRunId: string): Promise<readonly string[]>;
  isPublished(workflowId: string): Promise<boolean>;
  insertChild(opts: RecoveryChildInsert): Promise<boolean>;
  link(sourceRunId: string, childRunId: string, boundary: number): Promise<void>;
  copyPrefix(sourceRunId: string, childRunId: string): Promise<void>;
}

export function createRecoveryRepository(
  db: Kysely<Database>,
  { workspaceId }: WorkspaceScope,
): RecoveryRepository {
  return {
    async existing(sourceRunId: string): Promise<{ id: string; status: RunStatus | null } | null> {
      const result = await sql<{ id: string; status: RunStatus | null }>`
        SELECT link.child_run_id AS id, child.status
        FROM run_recoveries link
        LEFT JOIN runs child ON child.id = link.child_run_id AND child.workspace_id = link.workspace_id
        WHERE link.workspace_id = ${workspaceId} AND link.source_run_id = ${sourceRunId}
      `.execute(db);
      return result.rows[0] ?? null;
    },

    async sourceJobState(sourceRunId: string) {
      const row = await db
        .selectFrom('jobs')
        .select('state')
        .where('run_id', '=', sourceRunId)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      return row?.state;
    },

    async workersMatch(ceilingFeature, requiredFeatures) {
      const result = await sql<{ matches: boolean }>`
        SELECT relay_recovery_workers_match(
          ${ceilingFeature}, ${requiredFeatures}::text[], ${PRESENCE_FRESH_SECONDS}
        ) AS matches
      `.execute(db);
      return result.rows[0]?.matches === true;
    },

    async sourceFeatures(sourceRunId: string): Promise<readonly string[]> {
      const row = await db
        .selectFrom('runs')
        .select('required_features')
        .where('id', '=', sourceRunId)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      return row?.required_features ?? [];
    },

    async isPublished(workflowId: string): Promise<boolean> {
      const row = await db
        .selectFrom('workflows')
        .select('id')
        .where('id', '=', workflowId)
        .where('workspace_id', '=', workspaceId)
        .where('status', '=', 'published')
        .executeTakeFirst();
      return row !== undefined;
    },

    async insertChild(opts) {
      const { source } = opts;
      // Kept compact: pg_stat_activity shows a query's first 1024 bytes, and the lock-wait test
      // finds this statement by its FOR SHARE OF wf.
      const result = await sql<{ id: string }>`
INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input,
current_node_id, steps_executed, ai_tokens_used, recovery_inherited_ai_tokens, trace_id,
trace_parent, workspace_id, secret_pins, secret_binding, connection_pins, route_pins,
triggered_by_user_id, workflow_version, required_features, recovery_of, recovery_failure_of,
recovery_continuation)
SELECT ${opts.childId}, src.workflow_id, src.definition_snapshot, 'queued',
CASE WHEN src.trigger_type = 'on_failure' THEN src.trigger_type ELSE 'manual' END,
src.input, ${opts.currentNode}, ${opts.carried}, src.ai_tokens_used, src.ai_tokens_used,
${opts.traceId}, ${opts.traceParent}, src.workspace_id, src.secret_pins, src.secret_binding,
src.connection_pins, src.route_pins, ${opts.userId}, src.workflow_version,
${opts.requiredFeatures}::text[], src.id, coalesce(src.recovery_failure_of, src.failure_of),
${opts.continuation === null ? null : JSON.stringify(opts.continuation)}::jsonb
FROM runs src
JOIN workflows wf ON wf.id = src.workflow_id AND wf.workspace_id = src.workspace_id
WHERE src.id = ${source.id} AND src.workspace_id = ${workspaceId} AND wf.status = 'published'
FOR SHARE OF wf
RETURNING id
`.execute(db);
      return result.rows.length === 1;
    },

    async link(sourceRunId: string, childRunId: string, boundary: number): Promise<void> {
      await sql`
        INSERT INTO run_recoveries (workspace_id, source_run_id, child_run_id, boundary_seq)
        VALUES (${workspaceId}, ${sourceRunId}, ${childRunId}, ${boundary})
      `.execute(db);
    },

    async copyPrefix(sourceRunId: string, childRunId: string): Promise<void> {
      await sql`SELECT relay_copy_recovery_prefix(${sourceRunId}, ${childRunId})`.execute(db);
    },
  };
}
