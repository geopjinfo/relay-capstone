import { z } from 'zod';
import { ApprovalStatus, MAX_DECISION_COMMENT } from './approvals.js';

// The signed link token from an approval email (REQ-464). A POST body keeps it out of URLs and
// access logs once the console has read it from its own route.
const LinkToken = z.string().min(1).max(2_048);

export const EmailApprovalLinkRequest = z.strictObject({ token: LinkToken });
export type EmailApprovalLinkRequest = z.infer<typeof EmailApprovalLinkRequest>;

export const EmailApprovalLinkConfirm = z.strictObject({
  token: LinkToken,
  comment: z.string().trim().min(1).max(MAX_DECISION_COMMENT).optional(),
  // A gate with a form (REQ-287 part two) still needs its answers; the page reads its schema
  // from GET /approvals/{approval_id}.
  form: z.record(z.string(), z.unknown()).optional(),
});
export type EmailApprovalLinkConfirm = z.infer<typeof EmailApprovalLinkConfirm>;

/** What the confirm page shows before the person presses Confirm. */
export const EmailApprovalLinkPreview = z.object({
  decision: z.enum(['approve', 'reject']),
  run_id: z.string(),
  node_id: z.string(),
  step_seq: z.int().positive(),
  workflow_id: z.string().nullable(),
  expires_at: z.iso.datetime(),
  // Null when the gate was never reached; otherwise its approval, whatever its state now.
  approval_id: z.string().nullable(),
  approval_status: ApprovalStatus.nullable(),
});
export type EmailApprovalLinkPreview = z.infer<typeof EmailApprovalLinkPreview>;
