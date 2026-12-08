import type {
  ErrorBody,
  ReviewComment,
  ReviewCommentList,
  WorkflowReview,
  WorkflowReviewList,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  CommentRow,
  Reviewer,
  ReviewView,
  WorkflowReviewService,
} from '../services/workflow-review-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export type { Reviewer };

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface WorkflowReviewController {
  list(workflowId: string, limit: number): Res<WorkflowReviewList>;
  request(workflowId: string, who: Reviewer, source: AuditSource): Res<WorkflowReview>;
  decide(
    workflowId: string,
    reviewId: string,
    verdict: 'approved' | 'changes_requested',
    note: string | undefined,
    who: Reviewer,
    source: AuditSource,
  ): Res<WorkflowReview>;
  withdraw(
    workflowId: string,
    reviewId: string,
    who: Reviewer,
    source: AuditSource,
  ): Res<WorkflowReview>;
  comments(workflowId: string, reviewId: string, limit: number): Res<ReviewCommentList>;
  comment(
    workflowId: string,
    reviewId: string,
    nodeId: string | undefined,
    body: string,
    who: Reviewer,
    source: AuditSource,
  ): Res<ReviewComment>;
}

const toWire = (r: ReviewView): WorkflowReview => ({
  id: r.id,
  workflow_id: r.workflowId,
  definition_sha256: r.definitionSha256,
  status: r.status,
  current: r.current,
  requested_by: r.requestedBy,
  requested_at: r.requestedAt.toISOString(),
  decided_by: r.decidedBy,
  decided_at: r.decidedAt === null ? null : r.decidedAt.toISOString(),
  note: r.note,
});

const commentWire = (c: CommentRow): ReviewComment => ({
  id: c.id,
  review_id: c.reviewId,
  node_id: c.nodeId,
  author: c.author,
  body: c.body,
  created_at: c.createdAt.toISOString(),
});

/** Draft reviews (REQ-591). */
export function createWorkflowReviewController(
  service: WorkflowReviewService,
): WorkflowReviewController {
  return {
    async list(workflowId, limit) {
      const res = await service.list(workflowId, limit);
      return res.ok
        ? {
            status: SUCCESS_STATUS.listWorkflowReviews,
            body: {
              reviews: res.value.reviews.map(toWire),
              requires_review: res.value.requiresReview,
            },
          }
        : toErrorResult(res.error);
    },
    async request(workflowId, who, source) {
      const res = await service.request(workflowId, who, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: res.value.created
          ? SUCCESS_STATUS.requestWorkflowReview
          : SUCCESS_STATUS.workflowReviewAlreadyOpen,
        body: toWire(res.value.review),
      };
    },
    async decide(workflowId, reviewId, verdict, note, who, source) {
      const res = await service.decide(workflowId, reviewId, verdict, note ?? null, who, source);
      return res.ok
        ? { status: SUCCESS_STATUS.decideWorkflowReview, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async withdraw(workflowId, reviewId, who, source) {
      const res = await service.withdraw(workflowId, reviewId, who, source);
      return res.ok
        ? { status: SUCCESS_STATUS.decideWorkflowReview, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async comments(workflowId, reviewId, limit) {
      const res = await service.comments(workflowId, reviewId, limit);
      return res.ok
        ? {
            status: SUCCESS_STATUS.listReviewComments,
            body: { comments: res.value.map(commentWire) },
          }
        : toErrorResult(res.error);
    },
    async comment(workflowId, reviewId, nodeId, body, who, source) {
      const res = await service.comment(workflowId, reviewId, nodeId ?? null, body, who, source);
      return res.ok
        ? { status: SUCCESS_STATUS.addReviewComment, body: commentWire(res.value) }
        : toErrorResult(res.error);
    },
  };
}
