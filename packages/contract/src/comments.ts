import { z } from 'zod';

export const COMMENT_BODY_MAX = 4_000;
export const COMMENT_ID = /^cmt_[0-9a-f]{24}$/;

/**
 * `POST /workflows/{id}/comments` (REQ-331). Without `thread_id` it starts a thread on `node_id`;
 * with one it replies to that thread, and `node_id` must be the thread's step.
 * `@email` names a workspace member; a name that matches nobody stays plain text.
 */
export const StepCommentCreateRequest = z.strictObject({
  node_id: z.string().min(1).max(200),
  body: z
    .string()
    .max(COMMENT_BODY_MAX)
    .refine((b) => b.trim() !== '', 'must not be blank'),
  thread_id: z.string().regex(COMMENT_ID).optional(),
});
export type StepCommentCreateRequest = z.infer<typeof StepCommentCreateRequest>;

export const StepComment = z.strictObject({
  id: z.string(),
  node_id: z.string(),
  body: z.string(),
  /** A member's email, `API key <name>`, or `Demo token`. */
  author: z.string(),
  yours: z.boolean(),
  /** The members the comment mentions, by email. */
  mentions: z.array(z.string()),
  mentions_you: z.boolean(),
  created_at: z.string(),
});
export type StepComment = z.infer<typeof StepComment>;

export const StepThread = StepComment.extend({
  resolved_at: z.string().nullable(),
  resolved_by: z.string().nullable(),
  /** Oldest first. */
  replies: z.array(StepComment),
});
export type StepThread = z.infer<typeof StepThread>;

export const StepThreadList = z.strictObject({
  /** Oldest first; resolved threads included, so a client can show them folded. */
  threads: z.array(StepThread),
});
export type StepThreadList = z.infer<typeof StepThreadList>;

export const StepCommentListQuery = z.strictObject({
  node_id: z.string().min(1).max(200).optional(),
});
export type StepCommentListQuery = z.infer<typeof StepCommentListQuery>;

export const StepThreadParams = z.strictObject({
  workflowId: z.string().min(1),
  threadId: z.string().regex(COMMENT_ID),
});
export type StepThreadParams = z.infer<typeof StepThreadParams>;
