import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';
import { BoundTime, RunStatusSchema } from './runs.js';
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
  context_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe(
      'With RELAY_APPROVAL_RECEIPTS (REQ-383): sha256 of the RFC 8785 JSON of {v: 1, approval_id, step_seq, message}. Send it back as Relay-Context-SHA256 on approve or reject to decide only this gate as shown',
    ),
});

/** The context header's value (REQ-383): 64 lowercase hex characters. */
export const ContextSha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** Approve and reject's headers with approval receipts on (REQ-383); other headers pass. */
export const ApprovalContextHeaders = z.looseObject({
  'relay-context-sha256': ContextSha256.optional().describe(
    "The approval's context_sha256 as the caller showed it; a different value is refused with 409 approval_context_mismatch and nothing is decided",
  ),
});

/** One link of a run's approval receipt chain (REQ-383). */
export const ApprovalReceipt = z.strictObject({
  chain_index: z.int().positive(),
  approval_id: z.string(),
  node_id: z.string(),
  step_seq: z.int().positive(),
  decision: z.enum(['approved', 'rejected']),
  decided_by: z.string(),
  decided_via: z.string().nullable().describe('null for the system, such as an expiry'),
  decided_at: Timestamp.describe('Millisecond precision: the time the receipt hash covers'),
  context_sha256: ContextSha256,
  context_verified: z
    .boolean()
    .describe('true when the decider sent Relay-Context-SHA256 and it matched'),
  prev_receipt_sha256: ContextSha256.nullable().describe('null on the first link'),
  receipt_sha256: ContextSha256,
});

/** `GET /runs/{runId}/approval-receipts` (REQ-383, production with the flag). */
export const ApprovalReceiptChain = z.strictObject({
  receipts: z.array(ApprovalReceipt).describe('Oldest first'),
  chain_consistent: z
    .boolean()
    .describe(
      "Every link's hash, index and back-link recompute. It can't show a whole tail rewritten by the database owner; the decision audit rows carry each receipt_sha256 for that",
    ),
  broken_at: z.int().positive().nullable().describe('The first link that fails; null when none'),
});
export type ApprovalReceiptChain = z.infer<typeof ApprovalReceiptChain>;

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

export const DECISION_LOG_PAGE_MAX = 200;
export const DECISION_LOG_PAGE_DEFAULT = 50;
/** The most decisions one export holds; more is refused with `range_too_large`. */
export const DECISION_LOG_EXPORT_MAX = 10_000;

/** Filters shared by the decisions log and its export (REQ-371); each one set narrows, with AND. */
const DecisionLogFilterShape = {
  decider: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe('Only decisions by this decider: the recorded decided_by or decided_by_user_id'),
  workflowId: z.string().min(1).max(255).optional().describe('Only decisions on this workflow'),
  outcome: z.enum(['approved', 'rejected']).optional().describe('Only this outcome'),
  from: BoundTime.optional().describe('Only decisions made at or after this time'),
  to: BoundTime.optional().describe('Only decisions made before this time'),
};

/** `GET /approvals/decisions` query (REQ-371, production only). */
export const DecisionLogQuery = z.strictObject({
  ...DecisionLogFilterShape,
  limit: QueryInt.pipe(z.int().min(1).max(DECISION_LOG_PAGE_MAX))
    .default(DECISION_LOG_PAGE_DEFAULT)
    .describe(
      `Rows per page, 1 to ${String(DECISION_LOG_PAGE_MAX)}; default ${String(DECISION_LOG_PAGE_DEFAULT)}`,
    ),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("The previous page's next_cursor, with the same filters; opaque"),
});
export type DecisionLogQuery = z.infer<typeof DecisionLogQuery>;

/** `GET /approvals/decisions/export` query: the log's filters, no paging; the file is CSV. */
export const DecisionLogExportQuery = z.strictObject(DecisionLogFilterShape);
export type DecisionLogExportQuery = z.infer<typeof DecisionLogExportQuery>;

export const DecisionLogPage = z.strictObject({
  decisions: z.array(ProductionApproval).describe('Newest decision first'),
  next_cursor: z.string().nullable().describe('Pass back as cursor; null on the last page'),
});
export type DecisionLogPage = { decisions: Approval[]; next_cursor: string | null };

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
