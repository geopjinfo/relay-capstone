import { z } from 'zod';
import { QueryInt } from './common.js';

/**
 * The fixed rubric for a workflow's risk (REQ-601, D-1576). Each step that touches something
 * scores its base points, less what guards it; the workflow's score is the sum. Changing a number
 * here changes every score, so it is a decision, not a tweak.
 */
export const RISK_TOUCHES = {
  /** `order_action`: moves money or goods. */
  money: 4,
  /** `http_request` with a writing method, or a writing `call_operation`. */
  data_write: 3,
  /** `notify` or `send_email`: an outbound email or message. */
  message: 1,
  /** `http_request` or `call_operation` that only reads. */
  external_http: 1,
  /** An `ai` step whose prompt templates run data, or any `agent` step. */
  ai_untrusted: 2,
  /** Any `ai` or `agent` step while no AI budget covers the workflow. */
  ai_spend: 1,
} as const;
export const RISK_TOUCH_CODES = [
  'money',
  'data_write',
  'message',
  'external_http',
  'ai_untrusted',
  'ai_spend',
] as const satisfies readonly (keyof typeof RISK_TOUCHES)[];
export type RiskTouch = (typeof RISK_TOUCH_CODES)[number];

export const RISK_GUARDS = {
  /**
   * An approval on every path to the step, read as publish reads paths; a money step needs one no
   * earlier money step used.
   */
  approval: 2,
  /** The step's idempotency badge is `honoured`, so a retry can't repeat it. */
  idempotency: 1,
  /** `guards.ai_input` is `block` or `require_approval`. */
  input_guard: 2,
  /** `guards.ai_input` is `record`: seen, not stopped. */
  input_guard_record: 1,
} as const;
export const RISK_GUARD_CODES = [
  'approval',
  'idempotency',
  'input_guard',
  'input_guard_record',
] as const satisfies readonly (keyof typeof RISK_GUARDS)[];
export type RiskGuard = (typeof RISK_GUARD_CODES)[number];

/** Score at or above each bound; below `medium` is low. */
export const RISK_BOUNDS = { medium: 3, high: 7 } as const;
export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const RiskReason = z.object({
  touch: z.enum(RISK_TOUCH_CODES),
  node_id: z.string().nullable().describe('The step; null for a workflow-wide item'),
  points: z.int().min(0).describe('What it adds after its guards'),
  guards: z.array(z.enum(RISK_GUARD_CODES)),
  text: z.string(),
});
export type RiskReason = z.infer<typeof RiskReason>;

export const WorkflowRisk = z.object({
  workflow_id: z.string(),
  version: z.int().min(1).nullable().describe('The version read; null when the draft was read'),
  level: z.enum(RISK_LEVELS),
  score: z.int().min(0),
  reasons: z.array(RiskReason).describe('In step order, workflow-wide items last'),
});
export type WorkflowRisk = z.infer<typeof WorkflowRisk>;

export const WorkflowRiskQuery = z
  .strictObject({
    version: QueryInt.pipe(z.int().min(1))
      .optional()
      .describe('A published version; the serving version, else the draft, when left out'),
    draft: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional()
      .describe('Score the stored draft, such as a live-edit draft before it is published'),
  })
  .refine((q) => !(q.draft === true && q.version !== undefined), {
    error: 'version and draft=true name different definitions; send one',
  });
export type WorkflowRiskQuery = z.infer<typeof WorkflowRiskQuery>;
