import { z } from 'zod';
import { Timestamp } from './common.js';
import { RunStatusSchema } from './runs.js';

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
});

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
