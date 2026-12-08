import { z } from 'zod';
import { ErrorBody } from './errors.js';
import { IDEMPOTENCY_SOURCES, IDEMPOTENCY_SUPPORT } from './idempotency.js';
import { Run, RunStatusSchema, Step } from './runs.js';

export const RecoverRequest = z.strictObject({ confirm: z.literal(true) });
export const RecoveryChild = z.strictObject({
  run_id: z.string(),
  status: RunStatusSchema,
  recovery_of: z.string(),
});
export const RecoveryCreated = RecoveryChild.extend({ status: z.literal('queued') });

const occurrence = z.strictObject({ node_id: z.string(), step_seq: z.int().positive() });

const ImpactStep = occurrence.extend({
  badge: z
    .strictObject({
      support: z.enum(IDEMPOTENCY_SUPPORT),
      source: z.enum(IDEMPOTENCY_SOURCES),
      by: z.string().nullable(),
    })
    .nullable()
    .describe(
      "The step's idempotency badge within one run (REQ-480); null for a step with no side effect",
    ),
});

/** What a recovery does to each step, read from the source trace (REQ-582). */
export const RecoveryImpact = z.strictObject({
  carried: z
    .array(ImpactStep)
    .describe('Sends the source already made. The new run carries them and never sends them again'),
  runs_again: z
    .array(
      ImpactStep.extend({
        checked_first: z
          .literal(true)
          .optional()
          .describe(
            'The send may have landed; the new run sends it only if the lookup before it says it did not (REQ-481)',
          ),
      }),
    )
    .describe(
      'The failed step, which runs again in the new run under a new key; for a checked-first send, its lookup and check first',
    ),
  gates_asked_again: z.array(occurrence.extend({ action: z.enum(['reask', 'restart']) })),
  blocked: z
    .array(ImpactStep.extend({ reason: z.literal('unknown_dispatch_outcome') }))
    .describe(
      "Sends that may have landed without a recorded result. Recovery stays refused while any is listed, honoured badge or not, because the new run's keys are new (ADR-0009)",
    ),
});

export const RecoveryPreview = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('eligible'),
    restart: occurrence,
    carried_step_count: z.int().nonnegative(),
    skipped_effects: z.array(occurrence),
    gate: occurrence.extend({ action: z.enum(['reask', 'restart']) }).nullable(),
    remaining_steps: z.int().nonnegative(),
    continuation_node_id: z.string().optional(),
    impact: RecoveryImpact.optional(),
  }),
  z.strictObject({
    outcome: z.literal('ineligible'),
    reason: z.string(),
    impact: RecoveryImpact.optional().describe(
      'Sent only when the refusal comes from a blocked step (REQ-582)',
    ),
  }),
  RecoveryChild.extend({ outcome: z.literal('existing_child') }),
]);

export type RecoveryPreview = z.infer<typeof RecoveryPreview>;
export type RecoveryImpact = z.infer<typeof RecoveryImpact>;
export type RecoveryChild = z.infer<typeof RecoveryChild>;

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
  /** The call_workflow step that started this run (REQ-285); present only on such a run. */
  parent_run: z.strictObject({ run_id: z.string(), step_seq: z.int().positive() }).optional(),
  /** The runs this run's call_workflow steps started, by step (REQ-285); present when any. */
  child_runs: z
    .array(
      z.strictObject({
        run_id: z.string(),
        step_seq: z.int().positive(),
        workflow_id: z.string(),
        status: RunStatusSchema,
      }),
    )
    .optional(),
  /**
   * The tenant whose API key started this run and the secret names its bindings swapped in
   * (REQ-384); present only on such a run. Names only, never a value.
   */
  secret_binding: z
    .strictObject({ tenant: z.string(), aliases: z.record(z.string(), z.string()) })
    .optional(),
  steps: z.array(ProductionStep),
});
const ProductionRunOverview = ProductionRun.extend({ steps: z.array(ProductionStepSummary) });
export const ProductionRunResponse = z.union([ProductionRun, ProductionRunOverview]);
/** A production run's links to the run that called it and the runs it called (REQ-285). */
export type RunLinks = Pick<z.infer<typeof ProductionRun>, 'parent_run' | 'child_runs'>;
/** A tenant run's binding (REQ-384); only a production api with the flag sends it, to members. */
export type RunSecretBinding = Pick<z.infer<typeof ProductionRun>, 'secret_binding'>;
