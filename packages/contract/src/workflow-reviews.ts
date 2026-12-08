import { z } from 'zod';
import { Timestamp } from './common.js';

/** How many reviews of one workflow a list returns, newest first (REQ-591). */
export const REVIEW_LIST_MAX = 50;
export const REVIEW_NOTE_MAX = 2_000;

export const WORKFLOW_REVIEW_STATUSES = [
  'requested',
  'approved',
  'changes_requested',
  'withdrawn',
] as const;

export const WorkflowReview = z.strictObject({
  id: z.string(),
  workflow_id: z.string(),
  definition_sha256: z
    .string()
    .describe('The sha256 of the draft this review covers; an edit after it needs a new review'),
  status: z.enum(WORKFLOW_REVIEW_STATUSES),
  current: z
    .boolean()
    .describe("Whether it covers the workflow's draft as it is now, so publish would accept it"),
  requested_by: z.string(),
  requested_at: Timestamp,
  decided_by: z.string().nullable(),
  decided_at: Timestamp.nullable(),
  note: z.string().nullable(),
});
export type WorkflowReview = z.infer<typeof WorkflowReview>;

export const WorkflowReviewList = z.strictObject({
  reviews: z.array(WorkflowReview).describe('Newest first'),
  requires_review: z
    .boolean()
    .describe('Whether publish_requires_review is on, so publish needs an approved review'),
});
export type WorkflowReviewList = z.infer<typeof WorkflowReviewList>;

export const ReviewParams = z.strictObject({
  workflowId: z.string().min(1).max(100),
  reviewId: z.string().min(1).max(80),
});
export type ReviewParams = z.infer<typeof ReviewParams>;

/** A reviewer's verdict, with an optional note for the author. */
export const ReviewDecisionRequest = z
  .strictObject({
    note: z.string().trim().min(1).max(REVIEW_NOTE_MAX).optional(),
  })
  .default({});
export type ReviewDecisionRequest = z.infer<typeof ReviewDecisionRequest>;

/** How many comments one review holds and lists, oldest first (REQ-591). */
export const REVIEW_COMMENTS_MAX = 500;

export const ReviewComment = z.strictObject({
  id: z.string(),
  review_id: z.string(),
  node_id: z
    .string()
    .nullable()
    .describe('The node of the draft it is about; null for the whole draft'),
  author: z.string(),
  body: z.string(),
  created_at: Timestamp,
});
export type ReviewComment = z.infer<typeof ReviewComment>;

export const ReviewCommentList = z.strictObject({
  comments: z.array(ReviewComment).describe('Oldest first'),
});
export type ReviewCommentList = z.infer<typeof ReviewCommentList>;

export const ReviewCommentRequest = z.strictObject({
  node_id: z.string().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(REVIEW_NOTE_MAX),
});
export type ReviewCommentRequest = z.infer<typeof ReviewCommentRequest>;
