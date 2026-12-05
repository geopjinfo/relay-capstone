import { sql, type Kysely } from 'kysely';
import type { Database, WorkspaceRoleColumn } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** One version of a gate's approval policy (REQ-287). */
export interface ApprovalPolicy {
  readonly workflowId: string;
  readonly nodeId: string;
  readonly version: number;
  readonly requiredApprovals: number;
  /** Empty means anyone the workflow's permissions let decide. */
  readonly approverUserIds: readonly string[];
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface NewApprovalPolicy {
  readonly requiredApprovals: number;
  readonly approverUserIds: readonly string[];
}

export interface ApprovalVote {
  readonly userId: string;
  readonly role: WorkspaceRoleColumn;
  readonly comment: string | null;
  readonly votedAt: Date;
}

export interface ApprovalPolicyRepository {
  /** The newest version of each gate's policy on a workflow, by node id. */
  listCurrent(workflowId: string): Promise<ApprovalPolicy[]>;
  /**
   * Appends version `expected + 1` if the newest version is still `expected` (0 for none);
   * undefined when another write got there first.
   */
  put(
    workflowId: string,
    nodeId: string,
    expected: number,
    policy: NewApprovalPolicy,
    actor: string,
  ): Promise<ApprovalPolicy | undefined>;
  /** The version a run follows: the newest created no later than the run itself. */
  pinnedFor(runId: string, workflowId: string, nodeId: string): Promise<ApprovalPolicy | null>;
  /** Records a vote; false if this person has already voted on this gate. */
  castVote(approvalId: string, vote: Omit<ApprovalVote, 'votedAt'>): Promise<boolean>;
  listVotes(approvalId: string): Promise<ApprovalVote[]>;
}

const COLUMNS = [
  'workflow_id',
  'node_id',
  'version',
  'required_approvals',
  'approver_user_ids',
  'created_by',
  'created_at',
] as const;

interface PolicyRow {
  workflow_id: string;
  node_id: string;
  version: number;
  required_approvals: number;
  approver_user_ids: string[];
  created_by: string;
  created_at: Date;
}

const toPolicy = (row: PolicyRow): ApprovalPolicy => ({
  workflowId: row.workflow_id,
  nodeId: row.node_id,
  version: row.version,
  requiredApprovals: row.required_approvals,
  approverUserIds: row.approver_user_ids,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

/** The api's approval policies and votes; the worker never reads them. */
export function createApprovalPolicyRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): ApprovalPolicyRepository {
  const ws = scope.workspaceId;
  const policies = () =>
    db.selectFrom('approval_policies').select(COLUMNS).where('workspace_id', '=', ws);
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
        .insertInto('approval_policies')
        .columns([
          'workspace_id',
          'workflow_id',
          'node_id',
          'version',
          'required_approvals',
          'approver_user_ids',
          'created_by',
        ])
        .expression(
          db
            .selectNoFrom([
              sql<string>`${ws}`.as('workspace_id'),
              sql<string>`${workflowId}`.as('workflow_id'),
              sql<string>`${nodeId}`.as('node_id'),
              sql<number>`${expected + 1}::integer`.as('version'),
              sql<number>`${policy.requiredApprovals}::integer`.as('required_approvals'),
              sql<string[]>`${[...policy.approverUserIds]}::text[]`.as('approver_user_ids'),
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

    async pinnedFor(runId, workflowId, nodeId) {
      // Compared in SQL, so the run's microseconds aren't cut to a JS Date's milliseconds.
      const row = await policies()
        .where('workflow_id', '=', workflowId)
        .where('node_id', '=', nodeId)
        .where('created_at', '<=', (eb) =>
          eb.selectFrom('runs').select('created_at').where('id', '=', runId),
        )
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row === undefined ? null : toPolicy(row);
    },

    async castVote(approvalId, vote) {
      const row = await db
        .insertInto('approval_votes')
        .values({
          approval_id: approvalId,
          workspace_id: ws,
          user_id: vote.userId,
          role: vote.role,
          comment: vote.comment,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('user_id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async listVotes(approvalId) {
      const rows = await db
        .selectFrom('approval_votes')
        .select(['user_id', 'role', 'comment', 'voted_at'])
        .where('workspace_id', '=', ws)
        .where('approval_id', '=', approvalId)
        .orderBy('voted_at')
        .orderBy('user_id')
        .execute();
      return rows.map((r) => ({
        userId: r.user_id,
        role: r.role,
        comment: r.comment,
        votedAt: r.voted_at,
      }));
    },
  };
}
