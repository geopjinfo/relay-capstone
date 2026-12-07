import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';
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

/**
 * The production profile's approval (REQ-461, REQ-462): a decision can also come from Slack or
 * Teams, made as the linked Relay user. Graded answers `Approval`, so its document keeps the two
 * ways v1 knew.
 */
export const ProductionApproval = Approval.extend({
  decided_via: z.enum(['api_key', 'session', 'slack', 'teams']).optional(),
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

/**
 * The decision body with approval policies on (REQ-287 part two): `form` holds the answers to the
 * gate's form schema, and is refused on a gate that has none.
 */
export const DecisionFormRequest = z
  .strictObject({
    comment: z.string().trim().min(1).max(MAX_DECISION_COMMENT).optional(),
    form: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Answers to the gate's form; required when its policy has a form_schema"),
  })
  .nullish();
export type DecisionFormRequest = z.infer<typeof DecisionFormRequest>;

/** `GET /approvals?status=pending` is a plain list, as the contract shows it (13.1.5). */
export const ApprovalList = z.array(Approval);

/** With `limit` or `cursor` the reply is an `ApprovalPage`; with neither, the v1 list (REQ-225). */
export const ApprovalListQuery = z.strictObject({
  status: ApprovalStatus.optional(),
  limit: QueryInt.pipe(z.int().min(1).max(200))
    .optional()
    .describe('Rows per page, 1 to 200; asks for the paged reply'),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("The previous page's next_cursor, with the same status; opaque"),
});

/** The paged reply: pending oldest first, any other filter newest first, like the list. */
export const ApprovalPage = z.strictObject({
  approvals: z.array(Approval),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});

/** v1 list without paging parameters, the page with them. */
export const ApprovalListResponse = z.union([ApprovalList, ApprovalPage]);

/** `ApprovalListResponse` under the production profile (REQ-461). */
export const ProductionApprovalListResponse = z.union([
  z.array(ProductionApproval),
  z.strictObject({
    approvals: z.array(ProductionApproval),
    next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
  }),
]);

export const ApprovalParams = z.strictObject({ approvalId: z.string().min(1) });

/** Approve and reject: the decided approval and where its run now stands. */
export const DecisionResponse = Approval.extend({ run_status: RunStatusSchema });
export const ProductionDecisionResponse = ProductionApproval.extend({
  run_status: RunStatusSchema,
});

export type ApprovalStatus = z.infer<typeof ApprovalStatus>;
// The production shapes: every graded answer is one too, so code that reads either uses these.
export type Approval = z.infer<typeof ProductionApproval>;
export type ApprovalList = Approval[];
export type ApprovalParams = z.infer<typeof ApprovalParams>;
export type ApprovalListQuery = z.infer<typeof ApprovalListQuery>;
export type ApprovalPage = { approvals: Approval[]; next_cursor: string | null };
export type DecisionResponse = z.infer<typeof ProductionDecisionResponse>;
export type DecisionRequest = z.infer<typeof DecisionRequest>;
