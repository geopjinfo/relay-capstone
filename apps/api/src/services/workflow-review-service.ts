import { randomUUID } from 'node:crypto';
import type {
  AuditRepository,
  ReviewComment,
  UnitOfWork,
  WorkflowRepository,
  WorkflowReview,
  WorkflowReviewRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { definitionSha256 } from '../lib/definition-sha.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface WorkflowReviewRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getForUpdate'>;
  readonly workflowReviews: WorkflowReviewRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export type CommentRow = ReviewComment;

/** A review with whether it covers the stored draft as it is now. */
export interface ReviewView extends WorkflowReview {
  readonly current: boolean;
}

/** Who is acting: asking and deciding both need a signed-in person. */
export interface Reviewer {
  readonly id: string;
  readonly person: boolean;
}

export interface WorkflowReviewService {
  list(
    workflowId: string,
    limit: number,
  ): Promise<Result<{ readonly reviews: readonly ReviewView[]; readonly requiresReview: boolean }>>;
  /** `created` false when an open request already covers this draft. */
  request(
    workflowId: string,
    who: Reviewer,
    source: AuditSource,
  ): Promise<Result<{ readonly review: ReviewView; readonly created: boolean }>>;
  decide(
    workflowId: string,
    reviewId: string,
    verdict: 'approved' | 'changes_requested',
    note: string | null,
    who: Reviewer,
    source: AuditSource,
  ): Promise<Result<ReviewView>>;
  withdraw(
    workflowId: string,
    reviewId: string,
    who: Reviewer,
    source: AuditSource,
  ): Promise<Result<ReviewView>>;
  comments(
    workflowId: string,
    reviewId: string,
    limit: number,
  ): Promise<Result<readonly ReviewComment[]>>;
  comment(
    workflowId: string,
    reviewId: string,
    nodeId: string | null,
    body: string,
    who: Reviewer,
    source: AuditSource,
  ): Promise<Result<ReviewComment>>;
}

const notFound = (id: string) => fail('not_found', `Workflow ${id} not found`);
const noReview = (id: string) => fail('not_found', `No review ${id} on this workflow`);
const view = (r: WorkflowReview, draftSha: string): ReviewView => ({
  ...r,
  current: r.definitionSha256 === draftSha,
});
const audited = (workflowId: string, action: string, summary: Record<string, unknown>) =>
  ({ area: 'workflows', targetType: 'workflow', targetId: workflowId, action, summary }) as const;

/**
 * Draft reviews (REQ-591, D-1703). A review binds to the sha256 of the stored draft; publish with
 * publish_requires_review on needs an approved review of the exact draft it publishes. Each write
 * locks the workflow row first (workflows, then reviews) so a draft edit can't slip between
 * reading its hash and recording the decision.
 */
export function createWorkflowReviewService(deps: {
  readonly uow: UnitOfWork<WorkflowReviewRepositories>;
  readonly requiresReview: () => Promise<boolean>;
  /** Comments one review holds at most. */
  readonly maxComments: number;
}): WorkflowReviewService {
  const { uow } = deps;
  return {
    async list(workflowId, limit) {
      const requiresReview = await deps.requiresReview();
      return uow.transaction(async ({ workflows, workflowReviews }) => {
        const wf = await workflows.get(workflowId);
        if (wf === null) return notFound(workflowId);
        const sha = definitionSha256(wf.definition);
        const reviews = await workflowReviews.list(workflowId, limit);
        return ok({ reviews: reviews.map((r) => view(r, sha)), requiresReview });
      });
    },

    async request(workflowId, who, source) {
      // A key's id isn't its owner's, so a key asking would let its owner approve their own draft.
      if (!who.person)
        return fail('forbidden', 'A review is asked for by a signed-in member, not a key or token');
      return uow.transaction(async ({ workflows, workflowReviews, audit }) => {
        const wf = await workflows.getForUpdate(workflowId);
        if (wf === null) return notFound(workflowId);
        const sha = definitionSha256(wf.definition);
        const out = await workflowReviews.request({
          id: `rev_${randomUUID()}`,
          workflowId,
          definitionSha256: sha,
          requestedBy: who.id,
        });
        if (out.kind === 'already_open')
          return ok({ review: view(out.review, sha), created: false });
        if (out.superseded !== null)
          await recordAudit(
            audit,
            source,
            audited(workflowId, 'review_withdrawn', {
              review_id: out.superseded.id,
              superseded_by: out.review.id,
            }),
          );
        await recordAudit(
          audit,
          source,
          audited(workflowId, 'review_requested', {
            review_id: out.review.id,
            definition_sha256: sha,
          }),
        );
        return ok({ review: view(out.review, sha), created: true });
      });
    },

    async decide(workflowId, reviewId, verdict, note, who, source) {
      if (!who.person)
        return fail('forbidden', 'A review is decided by a signed-in member, not a key or token');
      return uow.transaction(async ({ workflows, workflowReviews, audit }) => {
        const wf = await workflows.getForUpdate(workflowId);
        if (wf === null) return notFound(workflowId);
        const review = await workflowReviews.get(reviewId);
        if (review === null || review.workflowId !== workflowId) return noReview(reviewId);
        if (review.status !== 'requested')
          return fail('review_not_open', `Review ${reviewId} is already ${review.status}`);
        if (review.requestedBy === who.id)
          return fail('forbidden', 'Someone other than the requester must review this draft');
        // The requester may not be who wrote the draft; whoever edited it can't approve it either.
        if (
          verdict === 'approved' &&
          (await workflowReviews.editedSincePublish(workflowId, who.id))
        )
          return fail(
            'forbidden',
            'You edited this draft since it was last published, so someone else must approve it',
          );
        const sha = definitionSha256(wf.definition);
        // Approving a draft that changed since the request would approve what the reviewer never saw.
        if (verdict === 'approved' && review.definitionSha256 !== sha)
          return fail(
            'review_stale',
            `The draft changed after review ${reviewId} was requested; request a new review`,
          );
        const decided = await workflowReviews.decide(reviewId, verdict, who.id, note);
        if (decided === null)
          return fail('review_not_open', `Review ${reviewId} is no longer open`);
        await recordAudit(
          audit,
          source,
          audited(
            workflowId,
            verdict === 'approved' ? 'review_approved' : 'review_changes_requested',
            {
              review_id: reviewId,
              definition_sha256: review.definitionSha256,
              requested_by: review.requestedBy,
            },
          ),
        );
        return ok(view(decided, sha));
      });
    },

    withdraw: (workflowId, reviewId, who, source) =>
      uow.transaction(async ({ workflows, workflowReviews, audit }) => {
        const wf = await workflows.getForUpdate(workflowId);
        if (wf === null) return notFound(workflowId);
        const review = await workflowReviews.get(reviewId);
        if (review === null || review.workflowId !== workflowId) return noReview(reviewId);
        if (review.requestedBy !== who.id)
          return fail('forbidden', 'Only the member who requested a review can withdraw it');
        const closed = await workflowReviews.decide(reviewId, 'withdrawn', who.id, null);
        if (closed === null)
          return fail('review_not_open', `Review ${reviewId} is already ${review.status}`);
        await recordAudit(
          audit,
          source,
          audited(workflowId, 'review_withdrawn', { review_id: reviewId }),
        );
        return ok(view(closed, definitionSha256(wf.definition)));
      }),

    comments: (workflowId, reviewId, limit) =>
      uow.transaction(async ({ workflows, workflowReviews }) => {
        if ((await workflows.get(workflowId)) === null) return notFound(workflowId);
        const review = await workflowReviews.get(reviewId);
        if (review === null || review.workflowId !== workflowId) return noReview(reviewId);
        return ok(await workflowReviews.comments(reviewId, limit));
      }),

    async comment(workflowId, reviewId, nodeId, body, who, source) {
      if (!who.person)
        return fail('forbidden', 'Review comments are written by a signed-in member');
      return uow.transaction(async ({ workflows, workflowReviews, audit }) => {
        // The workflow lock serialises comments, so the count below holds until the insert.
        const wf = await workflows.getForUpdate(workflowId);
        if (wf === null) return notFound(workflowId);
        const review = await workflowReviews.get(reviewId);
        if (review === null || review.workflowId !== workflowId) return noReview(reviewId);
        if (nodeId !== null && !wf.definition.nodes.some((n) => n.id === nodeId))
          return fail('invalid_request', `The draft has no node ${nodeId}`);
        if ((await workflowReviews.countComments(reviewId)) >= deps.maxComments)
          return fail(
            'invalid_request',
            `Review ${reviewId} already holds ${String(deps.maxComments)} comments`,
          );
        const added = await workflowReviews.addComment({
          id: `rvc_${randomUUID()}`,
          reviewId,
          nodeId,
          author: who.id,
          body,
        });
        // The body stays out of the audit trail; the comment row is its record.
        await recordAudit(
          audit,
          source,
          audited(workflowId, 'review_commented', {
            review_id: reviewId,
            comment_id: added.id,
            node_id: nodeId,
          }),
        );
        return ok(added);
      });
    },
  };
}
