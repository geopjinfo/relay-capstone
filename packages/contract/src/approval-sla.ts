import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';

/** The most pending gates one SLA read returns, oldest first (REQ-489). */
export const APPROVAL_SLA_MAX = 200;
/** The stats window bounds, in days. */
export const APPROVAL_STATS_MAX_DAYS = 90;

export const ApprovalSlaQuery = z.strictObject({
  limit: QueryInt.pipe(z.int().min(1).max(APPROVAL_SLA_MAX))
    .default(APPROVAL_SLA_MAX)
    .describe(`Pending gates to return, oldest first; at most ${String(APPROVAL_SLA_MAX)}`),
});
export type ApprovalSlaQuery = z.infer<typeof ApprovalSlaQuery>;

/** A named approver on a gate's pinned policy; email only while they are a member here. */
export const SlaApprover = z.strictObject({
  user_id: z.string(),
  email: z
    .string()
    .nullable()
    .describe('Null once the person is no longer a member of this workspace'),
});

/** Who can decide a gate and how many it takes, from the policy version it is pinned to. */
export const SlaPolicy = z.strictObject({
  version: z.int().min(1),
  required_approvals: z.int().min(1),
  approvals: z.int().min(0).describe('Approve votes counted so far'),
  approvers: z
    .array(SlaApprover)
    .describe("The policy's named approvers in its order; empty means any approver may decide"),
  assignee_input_path: z
    .string()
    .nullable()
    .describe('The run input path whose email also names an approver; null for none'),
  remind_every_seconds: z.int().min(1).nullable(),
});
export type SlaPolicy = z.infer<typeof SlaPolicy>;

export const PendingApprovalSla = z.strictObject({
  approval_id: z.string(),
  run_id: z.string(),
  workflow_id: z.string(),
  node_id: z.string(),
  opened_at: Timestamp,
  waiting_seconds: z.int().min(0),
  due_at: Timestamp.nullable().describe(
    "The gate's first deadline: its escalation, else its expiry. Null when its policy sets neither",
  ),
  overdue: z
    .boolean()
    .describe(
      'Past due_at: escalated, or past expiry and waiting for the sweep when the policy does not escalate',
    ),
  escalates_at: Timestamp.nullable(),
  expires_at: Timestamp.nullable(),
  escalated_to: z
    .array(z.string())
    .describe('The backup approvers who may decide it now; empty until it escalates'),
  policy: SlaPolicy.nullable().describe(
    'The pinned policy version: newest created no later than the run. Null when there is none, ' +
      'or when RELAY_APPROVAL_POLICIES is off and decisions ignore policies',
  ),
});
export type PendingApprovalSla = z.infer<typeof PendingApprovalSla>;

export const ApprovalSlaResponse = z.strictObject({
  at: Timestamp.describe('The time every wait and flag here was measured at'),
  pending: z.array(PendingApprovalSla),
});
export type ApprovalSlaResponse = z.infer<typeof ApprovalSlaResponse>;

export const ApprovalStatsQuery = z.strictObject({
  days: QueryInt.pipe(z.int().min(1).max(APPROVAL_STATS_MAX_DAYS))
    .default(30)
    .describe(`Decisions made in the last N days, 1 to ${String(APPROVAL_STATS_MAX_DAYS)}`),
});
export type ApprovalStatsQuery = z.infer<typeof ApprovalStatsQuery>;

export const WorkflowApprovalStats = z.strictObject({
  workflow_id: z.string(),
  decided: z.int().min(0).describe('Approved or rejected by someone in the window'),
  median_seconds: z.number().nullable().describe('Median time from gate open to decision'),
  p95_seconds: z.number().nullable(),
  expired: z
    .int()
    .min(0)
    .describe('Gates the expiry sweep ended in the window, kept out of the times'),
  pending: z.int().min(0).describe('Gates waiting now'),
});

export const ApprovalStatsResponse = z.strictObject({
  days: z.int(),
  workflows: z.array(WorkflowApprovalStats),
});
export type ApprovalStatsResponse = z.infer<typeof ApprovalStatsResponse>;
