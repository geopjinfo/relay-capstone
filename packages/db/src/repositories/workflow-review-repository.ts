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
}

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
  };
}
