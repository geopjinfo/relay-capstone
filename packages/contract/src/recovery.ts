import { z } from 'zod';
import { ErrorBody } from './errors.js';
import { Run, RunStatusSchema, Step } from './runs.js';

export const RecoverRequest = z.strictObject({ confirm: z.literal(true) });
export const RecoveryChild = z.strictObject({
  run_id: z.string(),
  status: RunStatusSchema,
  recovery_of: z.string(),
});
export const RecoveryCreated = RecoveryChild.extend({ status: z.literal('queued') });

const occurrence = z.strictObject({ node_id: z.string(), step_seq: z.int().positive() });

export const RecoveryPreview = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('eligible'),
    restart: occurrence,
    carried_step_count: z.int().nonnegative(),
    skipped_effects: z.array(occurrence),
    gate: occurrence.extend({ action: z.enum(['reask', 'restart']) }).nullable(),
    remaining_steps: z.int().nonnegative(),
    continuation_node_id: z.string().optional(),
  }),
  z.strictObject({ outcome: z.literal('ineligible'), reason: z.string() }),
  RecoveryChild.extend({ outcome: z.literal('existing_child') }),
]);

export const RecoveryConflict = ErrorBody.extend({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
  }),
});

/** The input guard's verdict on an ai step's latest attempt (REQ-499); it never quotes the input. */
export const InputGuard = z.strictObject({
  policy: z.enum(['record', 'block', 'require_approval']),
  flagged: z.boolean(),
  /** How many rules matched. */
  score: z.int().nonnegative(),
  rules: z.array(
    z.enum(['hidden_instructions', 'instruction_override', 'secret_request', 'template_injection']),
  ),
  /** require_approval: the approval that let a flagged input reach the model. */
  approval_id: z.string().optional(),
});

export const ProductionStep = Step.extend({
  attempt: z.int().nonnegative(),
  carried_from: z.strictObject({ run_id: z.string(), step_seq: z.int().positive() }).optional(),
  guard: InputGuard.optional(),
});
const ProductionStepSummary = ProductionStep.omit({
  input: true,
  output: true,
  attempts: true,
  guard: true,
});
const ProductionRun = Run.extend({
  recovery_of: z.string().optional(),
  recovery_child_id: z.string().optional(),
  steps: z.array(ProductionStep),
});
const ProductionRunOverview = ProductionRun.extend({ steps: z.array(ProductionStepSummary) });
export const ProductionRunResponse = z.union([ProductionRun, ProductionRunOverview]);
