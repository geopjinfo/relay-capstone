import { z } from 'zod';
import { Timestamp } from './common.js';

/** The largest budget: $1,000,000,000 in micro-dollars, as the table allows. */
export const AI_BUDGET_MAX_MICROS = 1_000_000_000_000_000n;

export const AiBudgetScope = z
  .enum(['workspace', 'workflow', 'run'])
  .describe(
    'workspace and workflow: per calendar month, UTC; run: a cap on each run, of one workflow or of every workflow',
  );

const MICROS_DIGITS = /^(0|[1-9]\d{0,15})$/;
const Micros = z
  .string()
  .regex(MICROS_DIGITS)
  // Zod still runs a refine after a failed regex, and BigInt throws on anything but digits.
  .refine(
    (v) => !MICROS_DIGITS.test(v) || BigInt(v) <= AI_BUDGET_MAX_MICROS,
    'at most 1000000000000000',
  )
  .describe('Micro-dollars as digits: 1000000 is $1');

const WorkflowIdValue = z.string().min(1).max(512);

/** One budget as read (REQ-417). */
export const AiBudget = z.strictObject({
  scope: AiBudgetScope,
  workflow_id: z
    .string()
    .nullable()
    .describe(
      'The workflow a workflow budget or run cap is for; null for the workspace, or a run cap on every workflow',
    ),
  limit_micros: z.string().regex(/^\d{1,16}$/),
  spent_micros: z
    .string()
    .regex(/^\d{1,30}$/)
    .nullable()
    .describe('Booked this month for a workspace or workflow budget; null for a run cap'),
  updated_at: Timestamp,
  updated_by: z.string().nullable(),
});

export const AiBudgets = z.strictObject({
  month_start: Timestamp.describe('Where the current month began, UTC'),
  budgets: z.array(AiBudget),
});

/** `PUT /ai/budgets`: set one budget. */
export const AiBudgetUpdate = z
  .strictObject({
    scope: AiBudgetScope,
    workflow_id: WorkflowIdValue.optional().describe(
      'Required for a workflow budget, refused for the workspace, optional for a run cap',
    ),
    limit_micros: Micros,
  })
  .refine((b) => (b.scope === 'workflow') === (b.workflow_id !== undefined) || b.scope === 'run', {
    error: 'workflow_id is required for a workflow budget and refused for the workspace',
    path: ['workflow_id'],
  });

/** `DELETE /ai/budgets` query: which budget to remove. */
export const AiBudgetKeyQuery = z
  .strictObject({
    scope: AiBudgetScope,
    workflowId: WorkflowIdValue.optional(),
  })
  .refine((q) => (q.scope === 'workflow') === (q.workflowId !== undefined) || q.scope === 'run', {
    error: 'workflowId is required for a workflow budget and refused for the workspace',
    path: ['workflowId'],
  });

/** What a change did, for the caller and the audit row alike. */
export const AiBudgetChange = z.strictObject({
  before: z
    .string()
    .regex(/^\d{1,16}$/)
    .nullable(),
  after: z
    .string()
    .regex(/^\d{1,16}$/)
    .nullable(),
});

export type AiBudgetScope = z.infer<typeof AiBudgetScope>;
export type AiBudget = z.infer<typeof AiBudget>;
export type AiBudgets = z.infer<typeof AiBudgets>;
export type AiBudgetUpdate = z.infer<typeof AiBudgetUpdate>;
export type AiBudgetKeyQuery = z.infer<typeof AiBudgetKeyQuery>;
export type AiBudgetChange = z.infer<typeof AiBudgetChange>;
