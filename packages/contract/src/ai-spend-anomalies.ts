import { z } from 'zod';
import { QueryInt, Timestamp } from './common.js';
import { SPEND_ANOMALY_EVENT_TYPE } from './webhook-events.js';

// AI spend anomaly flags (REQ-598, D-1611): production profile routes behind RELAY_SPEND_ANOMALIES.

export const SPEND_ANOMALY_ID_PATTERN = /^san_[0-9a-f]{32}$/;

export const SpendAnomalyDriver = z
  .enum([
    'more_runs',
    'repair_calls',
    'more_tokens_per_call',
    'pricier_model',
    'price_change',
    'unclear',
  ])
  .describe(
    'What moved most against the trailing median: runs, calls per run (repair calls), tokens per call, or cost per token (a pricier model when a workflow changed its usual model, else a price change); unclear when nothing moved by a quarter',
  );
export type SpendAnomalyDriver = z.infer<typeof SpendAnomalyDriver>;

const Ratio = z.number().nonnegative();

export const AiSpendAnomaly = z.strictObject({
  id: z.string().regex(SPEND_ANOMALY_ID_PATTERN),
  subject_kind: z.enum(['workflow', 'model']),
  subject: z.string().describe('The workflow id, or the model that answered'),
  day: z.iso.date().describe('The UTC day judged'),
  metric: z
    .enum(['daily_spend', 'cost_per_run'])
    .describe("The day's spend, or its spend divided by its runs"),
  value_micros: z.string().regex(/^\d{1,19}$/),
  median_micros: z
    .string()
    .regex(/^\d{1,19}$/)
    .describe('The median over the 28 days before, from the first day it spent'),
  score: z
    .number()
    .positive()
    .describe('Robust z-score: 0.6745 (value - median) / MAD, at most 999.99'),
  driver: SpendAnomalyDriver,
  factors: z
    .strictObject({
      runs: Ratio.optional(),
      calls_per_run: Ratio.optional(),
      tokens_per_call: Ratio.optional(),
      cost_per_token: Ratio.optional(),
    })
    .describe("Each factor: the day's value over its trailing median"),
  created_at: Timestamp,
  acknowledged_at: Timestamp.nullable(),
  acknowledged_by: z.string().nullable(),
});
export type AiSpendAnomaly = z.infer<typeof AiSpendAnomaly>;

export const AiSpendAnomalies = z.strictObject({ anomalies: z.array(AiSpendAnomaly) });
export type AiSpendAnomalies = z.infer<typeof AiSpendAnomalies>;

export const AiSpendAnomaliesQuery = z.strictObject({
  limit: QueryInt.pipe(z.int().min(1).max(200)).optional(),
});
export type AiSpendAnomaliesQuery = z.infer<typeof AiSpendAnomaliesQuery>;

export const AiSpendAnomalyParams = z.strictObject({
  id: z.string().regex(SPEND_ANOMALY_ID_PATTERN),
});
export type AiSpendAnomalyParams = z.infer<typeof AiSpendAnomalyParams>;

export const AiSpendAnomalyAcknowledged = z.strictObject({
  anomaly: AiSpendAnomaly,
  already: z.boolean().describe('True when someone had acknowledged it before; nothing changed'),
});
export type AiSpendAnomalyAcknowledged = z.infer<typeof AiSpendAnomalyAcknowledged>;

/** What an `ai.spend_anomaly` delivery sends (Standard Webhooks shape: type, timestamp, data). */
export const SpendAnomalyWebhookPayload = z.strictObject({
  type: z.literal(SPEND_ANOMALY_EVENT_TYPE),
  timestamp: Timestamp,
  data: z.strictObject({
    workspace_id: z.string(),
    event_id: z.string(),
    anomaly_id: z.string().regex(SPEND_ANOMALY_ID_PATTERN),
    subject_kind: z.enum(['workflow', 'model']),
    subject: z.string(),
    day: z.iso.date(),
    metric: z.enum(['daily_spend', 'cost_per_run']),
    value_micros: z.string(),
    median_micros: z.string(),
    score: z.number(),
    driver: SpendAnomalyDriver,
  }),
});
export type SpendAnomalyWebhookPayload = z.infer<typeof SpendAnomalyWebhookPayload>;
