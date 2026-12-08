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
  /** The form each decider fills in, in the input_schema grammar; null for no form. */
  readonly formSchema: Readonly<Record<string, unknown>> | null;
  /** How long the gate waits before the sweep rejects it; null waits for good. */
  readonly expiresAfterSeconds: number | null;
  /** How long the gate waits before the backup approvers may decide too; null never (REQ-488). */
  readonly escalateAfterSeconds: number | null;
  /** The backup approvers; empty exactly when nothing escalates. */
  readonly escalationUserIds: readonly string[];
}

export interface NewApprovalPolicy {
  readonly requiredApprovals: number;
  readonly approverUserIds: readonly string[];
  readonly formSchema: Readonly<Record<string, unknown>> | null;
  readonly expiresAfterSeconds: number | null;
  readonly escalateAfterSeconds: number | null;
  readonly escalationUserIds: readonly string[];
}

/** A pending gate past its policy's wait, in the sweep's keyset order (REQ-287 part three). */
export interface DueExpiry {
  readonly approvalId: string;
  readonly createdAt: Date;
}

/** One decider's answers to a gate's form (REQ-287 part two). */
export interface ApprovalAnswer {
  readonly author: string;
  readonly decision: 'approved' | 'rejected';
  readonly policyVersion: number;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly answeredAt: Date;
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
  /** Stores a decider's answers; a repeat of the same author and decision keeps the first. */
  saveAnswer(approvalId: string, answer: Omit<ApprovalAnswer, 'answeredAt'>): Promise<void>;
  listAnswers(approvalId: string): Promise<ApprovalAnswer[]>;
  /** Pending gates whose pinned policy's wait has run out, oldest first, after `after`. */
  dueExpiries(limit: number, after?: DueExpiry): Promise<DueExpiry[]>;
  /** Whether this gate is still pending and past its pinned policy's wait, read now. */
  isExpired(approvalId: string): Promise<boolean>;
  /** Whether this gate is still pending and past its pinned policy's escalation, read now. */
  isEscalated(approvalId: string): Promise<boolean>;
}

const COLUMNS = [
  'workflow_id',
  'node_id',
  'version',
  'required_approvals',
  'approver_user_ids',
  'created_by',
  'created_at',
  'form_schema',
  'expires_after_seconds',
  'escalate_after_seconds',
  'escalation_user_ids',
] as const;

interface PolicyRow {
  workflow_id: string;
  node_id: string;
  version: number;
  required_approvals: number;
  approver_user_ids: string[];
  created_by: string;
  created_at: Date;
  form_schema: unknown;
  expires_after_seconds: number | null;
  escalate_after_seconds: number | null;
  escalation_user_ids: string[];
}

// jsonb comes back parsed; the CHECK keeps it an object, so anything else is a broken row.
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asObject = (value: unknown, what: string): Readonly<Record<string, unknown>> => {
  if (!isObject(value)) throw new Error(`${what} is not a JSON object`);
  return value;
};

const toPolicy = (row: PolicyRow): ApprovalPolicy => ({
  workflowId: row.workflow_id,
  nodeId: row.node_id,
  version: row.version,
  requiredApprovals: row.required_approvals,
  approverUserIds: row.approver_user_ids,
  createdBy: row.created_by,
  createdAt: row.created_at,
  formSchema: row.form_schema === null ? null : asObject(row.form_schema, 'form_schema'),
  expiresAfterSeconds: row.expires_after_seconds,
  escalateAfterSeconds: row.escalate_after_seconds,
  escalationUserIds: row.escalation_user_ids,
});

/**
 * Pending gates past the wait of the policy version their run follows: the same newest version
 * created no later than the run as `pinnedFor`, compared in SQL so microseconds aren't lost.
 */
function expiredGates(db: Kysely<Database>, ws: string) {
  return pastWait(db, ws, 'expires_after_seconds');
}

/** Pending gates past one of their pinned policy's waits: expiry, or escalation (REQ-488). */
function pastWait(
  db: Kysely<Database>,
  ws: string,
  wait: 'expires_after_seconds' | 'escalate_after_seconds',
) {
  return (
    db
      .selectFrom('approvals as a')
      .innerJoin('runs as r', 'r.id', 'a.run_id')
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('approval_policies as p')
            .select(`p.${wait} as wait`)
            .where('p.workspace_id', '=', ws)
            .whereRef('p.workflow_id', '=', 'r.workflow_id')
            .whereRef('p.node_id', '=', 'a.node_id')
            .whereRef('p.created_at', '<=', 'r.created_at')
            .orderBy('p.version', 'desc')
            .limit(1)
            .as('pin'),
        (join) => join.onTrue(),
      )
      .where('a.workspace_id', '=', ws)
      .where('a.status', '=', 'pending')
      // The shortest wait, so the pending index skips gates too young to have run out.
      .where(sql<boolean>`a.created_at <= now() - interval '60 seconds'`)
      .where('pin.wait', 'is not', null)
      .where(sql<boolean>`a.created_at + make_interval(secs => pin.wait) <= now()`)
  );
}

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
          'form_schema',
          'expires_after_seconds',
          'escalate_after_seconds',
          'escalation_user_ids',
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
              sql`${policy.formSchema === null ? null : JSON.stringify(policy.formSchema)}::jsonb`.as(
                'form_schema',
              ),
              sql<number | null>`${policy.expiresAfterSeconds}::integer`.as(
                'expires_after_seconds',
              ),
              sql<number | null>`${policy.escalateAfterSeconds}::integer`.as(
                'escalate_after_seconds',
              ),
              sql<string[]>`${[...policy.escalationUserIds]}::text[]`.as('escalation_user_ids'),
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

    async saveAnswer(approvalId, answer) {
      await db
        .insertInto('approval_answers')
        .values({
          approval_id: approvalId,
          workspace_id: ws,
          author: answer.author,
          decision: answer.decision,
          policy_version: answer.policyVersion,
          answers: JSON.stringify(answer.answers),
        })
        // Only a repeat of the same decision by the same author; its vote or decision then refuses.
        .onConflict((oc) => oc.columns(['approval_id', 'author', 'decision']).doNothing())
        .execute();
    },

    async listAnswers(approvalId) {
      const rows = await db
        .selectFrom('approval_answers')
        .select(['author', 'decision', 'policy_version', 'answers', 'answered_at'])
        .where('workspace_id', '=', ws)
        .where('approval_id', '=', approvalId)
        .orderBy('answered_at')
        .orderBy('author')
        .execute();
      return rows.map((r) => ({
        author: r.author,
        decision: r.decision,
        policyVersion: r.policy_version,
        answers: asObject(r.answers, 'answers'),
        answeredAt: r.answered_at,
      }));
    },

    async dueExpiries(limit, after) {
      // Paged on the time as a JS Date holds it (milliseconds), so the key a caller passes back
      // compares exactly; the microseconds Postgres keeps would return the last row again.
      const rows = await expiredGates(db, ws)
        .$if(after !== undefined, (qb) =>
          qb.where(
            sql<boolean>`(date_trunc('milliseconds', a.created_at), a.id) > (${after?.createdAt ?? new Date(0)}::timestamptz, ${after?.approvalId ?? ''})`,
          ),
        )
        .select(['a.id', 'a.created_at'])
        .orderBy(sql`date_trunc('milliseconds', a.created_at)`)
        .orderBy('a.id')
        .limit(limit)
        .execute();
      return rows.map((r) => ({ approvalId: r.id, createdAt: r.created_at }));
    },

    async isExpired(approvalId) {
      const row = await expiredGates(db, ws)
        .where('a.id', '=', approvalId)
        .select('a.id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async isEscalated(approvalId) {
      const row = await pastWait(db, ws, 'escalate_after_seconds')
        .where('a.id', '=', approvalId)
        .select('a.id')
        .executeTakeFirst();
      return row !== undefined;
    },
  };
}
