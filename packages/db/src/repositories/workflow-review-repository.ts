import { sql, type Kysely } from 'kysely';
import type { Database, WorkflowReviewStatus } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type { WorkflowReviewStatus };

/** A request to review a workflow's draft (REQ-591). */
export interface WorkflowReview {
  readonly id: string;
  readonly workflowId: string;
  readonly definitionSha256: string;
  readonly status: WorkflowReviewStatus;
  readonly requestedBy: string;
  readonly requestedAt: Date;
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly note: string | null;
}

export type ReviewRequestOutcome =
  /** `superseded` is the open request on an older draft this one replaced, if any. */
  | {
      readonly kind: 'requested';
      readonly review: WorkflowReview;
      readonly superseded: WorkflowReview | null;
    }
  /** An open request on this same draft already exists; nothing was written. */
  | { readonly kind: 'already_open'; readonly review: WorkflowReview };

/** A comment on a review, optionally on one node of the draft. */
export interface ReviewComment {
  readonly id: string;
  readonly reviewId: string;
  readonly nodeId: string | null;
  readonly author: string;
  readonly body: string;
  readonly createdAt: Date;
}

export interface WorkflowReviewRepository {
  /** Newest first, at most `limit`. */
  list(workflowId: string, limit: number): Promise<WorkflowReview[]>;
  get(id: string): Promise<WorkflowReview | null>;
  /**
   * Opens a review of the draft with this hash. An open request on another draft is withdrawn
   * by `requestedBy` first. The caller holds the workflow row's lock (workflows first).
   */
  request(fields: {
    readonly id: string;
    readonly workflowId: string;
    readonly definitionSha256: string;
    readonly requestedBy: string;
  }): Promise<ReviewRequestOutcome>;
  /** Moves an open request to its outcome; null when it is not open (or not there). */
  decide(
    id: string,
    status: Exclude<WorkflowReviewStatus, 'requested'>,
    by: string,
    note: string | null,
  ): Promise<WorkflowReview | null>;
  /** Whether an approved review covers exactly this draft. */
  approvedFor(workflowId: string, definitionSha256: string): Promise<boolean>;
  /**
   * Whether this member created or edited the workflow's draft since it was last published or
   * rolled back, signed in or through a key they created, or last wrote the builder draft a
   * commit brought in, going by the audit trail.
   */
  editedSincePublish(workflowId: string, userId: string): Promise<boolean>;
  /** Oldest first, at most `limit`. */
  comments(reviewId: string, limit: number): Promise<ReviewComment[]>;
  countComments(reviewId: string): Promise<number>;
  addComment(fields: {
    readonly id: string;
    readonly reviewId: string;
    readonly nodeId: string | null;
    readonly author: string;
    readonly body: string;
  }): Promise<ReviewComment>;
}

const COMMENT_COLUMNS = ['id', 'review_id', 'node_id', 'author', 'body', 'created_at'] as const;

const toComment = (r: {
  id: string;
  review_id: string;
  node_id: string | null;
  author: string;
  body: string;
  created_at: Date;
}): ReviewComment => ({
  id: r.id,
  reviewId: r.review_id,
  nodeId: r.node_id,
  author: r.author,
  body: r.body,
  createdAt: r.created_at,
});

const COLUMNS = [
  'id',
  'workflow_id',
  'definition_sha256',
  'status',
  'requested_by',
  'requested_at',
  'decided_by',
  'decided_at',
  'note',
] as const;

interface Row {
  id: string;
  workflow_id: string;
  definition_sha256: string;
  status: WorkflowReviewStatus;
  requested_by: string;
  requested_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  note: string | null;
}

const toReview = (r: Row): WorkflowReview => ({
  id: r.id,
  workflowId: r.workflow_id,
  definitionSha256: r.definition_sha256,
  status: r.status,
  requestedBy: r.requested_by,
  requestedAt: r.requested_at,
  decidedBy: r.decided_by,
  decidedAt: r.decided_at,
  note: r.note,
});

export function createWorkflowReviewRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): WorkflowReviewRepository {
  const ws = scope.workspaceId;
  const rows = () =>
    db.selectFrom('workflow_reviews').select(COLUMNS).where('workspace_id', '=', ws);
  const close = (
    id: string,
    status: Exclude<WorkflowReviewStatus, 'requested'>,
    by: string,
    note: string | null,
  ) =>
    db
      .updateTable('workflow_reviews')
      .set({ status, decided_by: by, decided_at: sql<Date>`now()`, note })
      .where('workspace_id', '=', ws)
      .where('id', '=', id)
      .where('status', '=', 'requested')
      .returning(COLUMNS)
      .executeTakeFirst();
  return {
    async list(workflowId, limit) {
      const found = await rows()
        .where('workflow_id', '=', workflowId)
        .orderBy('requested_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .execute();
      return found.map(toReview);
    },

    async get(id) {
      const row = await rows().where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toReview(row);
    },

    async request(f) {
      const open = await rows()
        .where('workflow_id', '=', f.workflowId)
        .where('status', '=', 'requested')
        .executeTakeFirst();
      if (open !== undefined && open.definition_sha256 === f.definitionSha256)
        return { kind: 'already_open', review: toReview(open) };
      const superseded =
        open === undefined
          ? undefined
          : await close(open.id, 'withdrawn', f.requestedBy, 'superseded by a newer draft');
      const inserted = await db
        .insertInto('workflow_reviews')
        .values({
          id: f.id,
          workspace_id: ws,
          workflow_id: f.workflowId,
          definition_sha256: f.definitionSha256,
          requested_by: f.requestedBy,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return {
        kind: 'requested',
        review: toReview(inserted),
        superseded: superseded === undefined ? null : toReview(superseded),
      };
    },

    async decide(id, status, by, note) {
      const row = await close(id, status, by, note);
      return row === undefined ? null : toReview(row);
    },

    async approvedFor(workflowId, sha) {
      const row = await db
        .selectFrom('workflow_reviews')
        .select('id')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('definition_sha256', '=', sha)
        .where('status', '=', 'approved')
        .executeTakeFirst();
      return row !== undefined;
    },

    async editedSincePublish(workflowId, userId) {
      // Event ids, not times: both the edit and the publish write their event after taking the
      // workflow row's lock, so for one workflow id order is commit order, while occurred_at is
      // each transaction's start. A builder commit names the draft's last writer as draft_by.
      const found = await sql<{ hit: number }>`
        SELECT 1 AS hit FROM audit_events e
        WHERE e.workspace_id = ${ws} AND e.target_type = 'workflow' AND e.target_id = ${workflowId}
          AND e.action IN ('created', 'updated')
          AND e.id > coalesce((
            SELECT max(f.id) FROM audit_events f
            WHERE f.workspace_id = ${ws} AND f.target_type = 'workflow'
              AND f.target_id = ${workflowId} AND f.action IN ('published', 'rolled_back')
          ), 0)
          AND (
            (e.actor_type = 'user' AND e.actor_id = ${userId})
            OR e.summary ->> 'draft_by' = ${`user:${userId}`}
            OR EXISTS (
              SELECT 1 FROM api_keys k
              WHERE k.workspace_id = ${ws} AND k.created_by_user_id = ${userId}
                AND ((e.actor_type = 'api_key' AND e.actor_id = k.id)
                  OR e.summary ->> 'draft_by' = 'api_key:' || k.id)
            )
          )
        LIMIT 1`.execute(db);
      return found.rows.length > 0;
    },

    async comments(reviewId, limit) {
      const found = await db
        .selectFrom('workflow_review_comments')
        .select(COMMENT_COLUMNS)
        .where('workspace_id', '=', ws)
        .where('review_id', '=', reviewId)
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit)
        .execute();
      return found.map(toComment);
    },

    async countComments(reviewId) {
      const row = await db
        .selectFrom('workflow_review_comments')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ws)
        .where('review_id', '=', reviewId)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async addComment(f) {
      const row = await db
        .insertInto('workflow_review_comments')
        .values({
          id: f.id,
          workspace_id: ws,
          review_id: f.reviewId,
          node_id: f.nodeId,
          author: f.author,
          body: f.body,
        })
        .returning(COMMENT_COLUMNS)
        .executeTakeFirstOrThrow();
      return toComment(row);
    },
  };
}
