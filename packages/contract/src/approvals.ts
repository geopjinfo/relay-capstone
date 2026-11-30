import { z } from 'zod';
import { Timestamp } from './common.js';
import { RunStatusSchema } from './runs.js';
import { WorkspaceRole } from './roles.js';

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'closed'] as const;
export const ApprovalStatus = z.enum(APPROVAL_STATUSES);

/** AC §4: at least `id` and `run_id`; the decider and time always exist, null until decided. */
export const Approval = z.strictObject({
  id: z.string(),
  run_id: z.string(),
  workflow_id: z.string(),
  node_id: z.string(),
  step_seq: z.int().positive(),
  message: z.string(),
  status: ApprovalStatus,
  decided_by: z.string().nullable(),
  decided_at: Timestamp.nullable(),
  created_at: Timestamp,
  // Who decided and how (REQ-214). Present only for a decision a person or an API key made, so
  // a demo-token decision, the only kind under graded, is the v1 object exactly.
  decided_via: z.enum(['api_key', 'session']).optional(),
  decided_by_user_id: z.string().optional(),
  decided_role: WorkspaceRole.optional(),
  comment: z.string().optional(),
});

/** The longest decision comment (REQ-214); the database CHECK holds the same bound. */
export const MAX_DECISION_COMMENT = 1_000;

/**
 * Approve and reject's optional body under the production profile (REQ-214). Graded keeps v1's
 * empty body, which this also accepts: no body, `null` or `{}`.
 */
export const DecisionRequest = z
  .strictObject({ comment: z.string().trim().min(1).max(MAX_DECISION_COMMENT).optional() })
  .nullish();

/** `GET /approvals?status=pending` is a plain list, as the contract shows it (13.1.5). */
export const ApprovalList = z.array(Approval);

export const ApprovalListQuery = z.strictObject({ status: ApprovalStatus.optional() });

export const ApprovalParams = z.strictObject({ approvalId: z.string().min(1) });

/** Approve and reject: the decided approval and where its run now stands. */
export const DecisionResponse = Approval.extend({ run_status: RunStatusSchema });

export type ApprovalStatus = z.infer<typeof ApprovalStatus>;
export type Approval = z.infer<typeof Approval>;
export type ApprovalList = z.infer<typeof ApprovalList>;
export type ApprovalParams = z.infer<typeof ApprovalParams>;
export type ApprovalListQuery = z.infer<typeof ApprovalListQuery>;
export type DecisionResponse = z.infer<typeof DecisionResponse>;
export type DecisionRequest = z.infer<typeof DecisionRequest>;
