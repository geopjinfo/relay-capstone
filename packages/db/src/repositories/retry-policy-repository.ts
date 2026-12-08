import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** One version of a node's retry policy (REQ-584). */
export interface RetryPolicyVersion {
  readonly workflowId: string;
  readonly nodeId: string;
  readonly version: number;
  readonly maxAttempts: number;
  readonly baseMs: number;
  readonly capMs: number;
  /** The error codes this node retries; empty retries nothing. */
  readonly retryOn: readonly string[];
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface NewRetryPolicy {
  readonly maxAttempts: number;
  readonly baseMs: number;
  readonly capMs: number;
  readonly retryOn: readonly string[];
}

export interface RetryPolicyRepository {
  /** The api's: the newest version of each node's policy on a workflow, by node id. */
  listCurrent(workflowId: string): Promise<RetryPolicyVersion[]>;
  /**
   * The api's: appends version `expected + 1` if the newest version is still `expected` (0 for
   * none); undefined when another write got there first.
   */
  put(
    workflowId: string,
    nodeId: string,
    expected: number,
    policy: NewRetryPolicy,
    actor: string,
  ): Promise<RetryPolicyVersion | undefined>;
  /**
   * The worker's, any workspace: the version a run follows for a node, the newest created no
   * later than the run itself; null when there is none and the node keeps the v1 rule.
   */
  pinnedFor(runId: string, nodeId: string): Promise<RetryPolicyVersion | null>;
}

const COLUMNS = [
  'workflow_id',
  'node_id',
  'version',
  'max_attempts',
  'base_ms',
  'cap_ms',
  'retry_on',
  'created_by',
  'created_at',
] as const;

interface PolicyRow {
  workflow_id: string;
  node_id: string;
  version: number;
  max_attempts: number;
  base_ms: number;
  cap_ms: number;
  retry_on: string[];
  created_by: string;
  created_at: Date;
}

const toPolicy = (row: PolicyRow): RetryPolicyVersion => ({
  workflowId: row.workflow_id,
  nodeId: row.node_id,
  version: row.version,
  maxAttempts: row.max_attempts,
  baseMs: row.base_ms,
  capMs: row.cap_ms,
  retryOn: row.retry_on,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

/** Node retry policies: the api lists and appends them, the worker reads the pinned one. */
export function createRetryPolicyRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): RetryPolicyRepository {
  const ws = scope.workspaceId;
  const policies = () =>
    db.selectFrom('retry_policies').select(COLUMNS).where('workspace_id', '=', ws);
  return {
    async listCurrent(workflowId) {
      const rows = await policies()
        .where('workflow_id', '=', workflowId)
        .distinctOn('node_id')
        .orderBy('node_id')
        .orderBy('version', 'desc')
        .execute();
      return rows.map(toPolicy);
    },

    async put(workflowId, nodeId, expected, policy, actor) {
      // The PRIMARY KEY makes two writers of the same next version collide; the WHERE makes a
      // writer that read an older version find nothing to insert.
      const row = await db
        .insertInto('retry_policies')
        .columns([
          'workspace_id',
          'workflow_id',
          'node_id',
          'version',
          'max_attempts',
          'base_ms',
          'cap_ms',
          'retry_on',
          'created_by',
        ])
        .expression(
          db
            .selectNoFrom([
              sql<string>`${ws}`.as('workspace_id'),
              sql<string>`${workflowId}`.as('workflow_id'),
              sql<string>`${nodeId}`.as('node_id'),
              sql<number>`${expected + 1}::integer`.as('version'),
              sql<number>`${policy.maxAttempts}::integer`.as('max_attempts'),
              sql<number>`${policy.baseMs}::integer`.as('base_ms'),
              sql<number>`${policy.capMs}::integer`.as('cap_ms'),
              sql<string[]>`${[...policy.retryOn]}::text[]`.as('retry_on'),
              sql<string>`${actor}`.as('created_by'),
            ])
            .where(
              sql<number>`coalesce((${policies()
                .clearSelect()
                .select((eb) => eb.fn.max('version').as('v'))
                .where('workflow_id', '=', workflowId)
                .where('node_id', '=', nodeId)}), 0)`,
              '=',
              expected,
            ),
        )
        .onConflict((oc) => oc.doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? undefined : toPolicy(row);
    },

    async pinnedFor(runId, nodeId) {
      // Keyed by the run's own workspace and workflow, not a scope: the worker serves them all.
      // Compared in SQL, so the run's microseconds aren't cut to a JS Date's milliseconds.
      const row = await db
        .selectFrom('retry_policies as p')
        .innerJoin('runs as r', (join) =>
          join
            .onRef('r.workspace_id', '=', 'p.workspace_id')
            .onRef('r.workflow_id', '=', 'p.workflow_id'),
        )
        .select(COLUMNS.map((c) => `p.${c}` as const))
        .where('r.id', '=', runId)
        .where('p.node_id', '=', nodeId)
        .whereRef('p.created_at', '<=', 'r.created_at')
        .orderBy('p.version', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined ? null : toPolicy(row);
    },
  };
}
