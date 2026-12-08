import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';

/** The newest runs one health read covers (REQ-376, D-1811); older runs in the window are left out. */
export const AI_HEALTH_RUN_CAP = 1000;
export const AI_HEALTH_MAX_DAYS = 31;
export const AI_HEALTH_DEFAULT_DAYS = 7;

/** `GET /workflows/{workflowId}/ai-health` query (REQ-376, production profile). */
export const AiHealthQuery = z.strictObject({
  days: QueryInt.pipe(z.int().min(1).max(AI_HEALTH_MAX_DAYS))
    .optional()
    .describe('Runs created in this many days before now; default 7, at most 31'),
});

const Count = z.int().nonnegative();

/** One output field whose schema declares an enum, counted over succeeded steps. */
export const AiHealthEnum = z.strictObject({
  field: z.string(),
  values: z
    .array(
      z.strictObject({ value: z.string().describe('The enum value as JSON text'), count: Count }),
    )
    .describe('Every enum value, in schema order'),
  other: Count.describe('Outputs without the field or with a value outside the enum'),
});

export const AiHealthNode = z.strictObject({
  node_id: z.string(),
  in_definition: z.boolean().describe('False for a node only older steps name'),
  steps: Count.describe('Ended steps: passed + repaired + schema_failed + other_failed'),
  passed: Count.describe('Succeeded on the first call'),
  repaired: Count.describe('Succeeded after the repair call'),
  schema_failed: Count.describe('Failed with ai_output_invalid'),
  other_failed: Count.describe('Failed with any other code'),
  tokens: z
    .strictObject({ p50: Count, p95: Count })
    .nullable()
    .describe('Prompt plus completion tokens by nearest rank; null when no step recorded any'),
  enums: z.array(AiHealthEnum),
});

/** Per `ai` node outcome counts over a workflow's newest runs (REQ-376, D-1811). */
export const AiHealth = z.strictObject({
  workflow_id: z.string(),
  version: z
    .int()
    .positive()
    .nullable()
    .describe('The version whose nodes and enums are read; null for the draft'),
  days: z.int().min(1).max(AI_HEALTH_MAX_DAYS),
  since: Timestamp,
  runs_read: Count,
  capped: z.boolean().describe('True when older runs in the window were left out'),
  nodes: z.array(AiHealthNode),
});

export type AiHealthQuery = z.infer<typeof AiHealthQuery>;
export type AiHealthEnum = z.infer<typeof AiHealthEnum>;
export type AiHealthNode = z.infer<typeof AiHealthNode>;
export type AiHealth = z.infer<typeof AiHealth>;
