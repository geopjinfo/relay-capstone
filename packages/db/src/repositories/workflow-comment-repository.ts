import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A review comment on a step (REQ-331); a root has `threadId` null. */
export interface CommentRow {
  readonly id: string;
  readonly nodeId: string;
  readonly threadId: string | null;
  readonly body: string;
  readonly author: string;
  readonly authorLabel: string;
  readonly mentionUserIds: readonly string[];
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
  readonly resolvedByLabel: string | null;
}

export interface NewComment {
  readonly id: string;
  readonly nodeId: string;
  readonly threadId: string | null;
  readonly body: string;
  readonly author: string;
  readonly authorLabel: string;
  readonly mentionUserIds: readonly string[];
}

/**
 * Comments one list returns: the cap plus room for rows written before the cap was serialised
 * (issue #618), so a list stays one bounded read.
 */
export const COMMENT_LIST_LIMIT = 1_100;

export interface WorkflowCommentRepository {
  /** Comments on the workflow, or on one step, oldest first, at most `COMMENT_LIST_LIMIT`. */
  list(workflowId: string, nodeId?: string): Promise<CommentRow[]>;
  get(workflowId: string, id: string): Promise<CommentRow | null>;
  /**
   * The workflow's comment count, after taking a per-workflow lock held to the end of the
   * transaction, so concurrent adds count one after another and can't pass the cap together.
   */
  countForAdd(workflowId: string): Promise<number>;
  /** The emails of these users, by id, in one read; ids with no user are left out. */
  emails(userIds: readonly string[]): Promise<Map<string, string>>;
  add(workflowId: string, comment: NewComment): Promise<CommentRow>;
  /**
   * Resolves (`by` set) an open root or reopens (`by` null) a resolved one. Returns the changed
   * row, or null when there is no such root or it was already so: a concurrent resolve that got
   * there first keeps its time and who did it.
   */
  setResolved(workflowId: string, id: string, by: string | null): Promise<CommentRow | null>;
}

const COLUMNS = [
  'id',
  'node_id',
  'thread_id',
  'body',
  'author',
  'author_label',
  'mention_user_ids',
  'created_at',
  'resolved_at',
  'resolved_by_label',
] as const;

interface Raw {
  readonly id: string;
  readonly node_id: string;
  readonly thread_id: string | null;
  readonly body: string;
  readonly author: string;
  readonly author_label: string;
  readonly mention_user_ids: string[];
  readonly created_at: Date;
  readonly resolved_at: Date | null;
  readonly resolved_by_label: string | null;
}

const toRow = (r: Raw): CommentRow => ({
  id: r.id,
  nodeId: r.node_id,
  threadId: r.thread_id,
  body: r.body,
  author: r.author,
  authorLabel: r.author_label,
  mentionUserIds: r.mention_user_ids,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
  resolvedByLabel: r.resolved_by_label,
});

export function createWorkflowCommentRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): WorkflowCommentRepository {
  const ws = scope.workspaceId;
  const base = (workflowId: string) =>
    db
      .selectFrom('workflow_comments')
      .select(COLUMNS)
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId);
  return {
    async list(workflowId, nodeId) {
      const q =
        nodeId === undefined ? base(workflowId) : base(workflowId).where('node_id', '=', nodeId);
      const rows = await q.orderBy('created_at').orderBy('id').limit(COMMENT_LIST_LIMIT).execute();
      return rows.map(toRow);
    },
    async get(workflowId, id) {
      const row = await base(workflowId).where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async countForAdd(workflowId) {
      const key = `relay.workflow_comments:${ws}:${workflowId}`;
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db);
      const row = await db
        .selectFrom('workflow_comments')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },
    async emails(userIds) {
      if (userIds.length === 0) return new Map();
      const rows = await db
        .selectFrom('users')
        .select(['id', 'email'])
        .where('id', 'in', [...new Set(userIds)])
        .execute();
      return new Map(rows.map((r) => [r.id, r.email]));
    },
    async add(workflowId, c) {
      const row = await db
        .insertInto('workflow_comments')
        .values({
          workspace_id: ws,
          workflow_id: workflowId,
          id: c.id,
          node_id: c.nodeId,
          thread_id: c.threadId,
          body: c.body,
          author: c.author,
          author_label: c.authorLabel,
          mention_user_ids: [...c.mentionUserIds],
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return toRow(row);
    },
    async setResolved(workflowId, id, by) {
      const row = await db
        .updateTable('workflow_comments')
        .set(
          by === null
            ? { resolved_at: null, resolved_by_label: null }
            : { resolved_at: sql<Date>`now()`, resolved_by_label: by },
        )
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('id', '=', id)
        .where('thread_id', 'is', null)
        .where('resolved_at', by === null ? 'is not' : 'is', null)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
  };
}
