import { z } from 'zod';
import { QueryInt } from './common.js';
import { BoundTime } from './runs.js';

export const AI_REQUEST_PAGE_MAX = 200;
export const AI_REQUEST_PAGE_DEFAULT = 50;
export const AI_REQUEST_CACHE = ['hit', 'miss', 'bypass'] as const;
export const AI_REQUEST_CHARGE = ['none', 'settled', 'expired', 'failed'] as const;

const Name = z.string().min(1).max(100);

/** `GET /ai/requests` query (REQ-419): the gateway's filters, combined with AND. */
export const AiRequestListQuery = z
  .strictObject({
    from: BoundTime.optional().describe('Only calls at or after this time'),
    to: BoundTime.optional().describe('Only calls before this time'),
    route: Name.optional().describe('Only calls to this route'),
    connection: Name.optional().describe('Only calls the named connection answered or failed'),
    model: Name.optional().describe('Only calls to this model'),
    status: QueryInt.pipe(z.int().min(100).max(599))
      .optional()
      .describe('Only calls with this HTTP status from the gateway'),
    fallback: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional()
      .describe('Only calls that did (true) or did not (false) fail over'),
    trace_id: z.string().min(1).max(64).optional().describe("Only calls with this run's trace_id"),
    run_id: z
      .string()
      .regex(/^run_[A-Za-z0-9-]{1,64}$/, 'must be a run id')
      .optional()
      .describe("Only this run's calls"),
    step_seq: QueryInt.pipe(z.int().min(1))
      .optional()
      .describe("Only this step's calls; needs run_id"),
    limit: QueryInt.pipe(z.int().min(1).max(AI_REQUEST_PAGE_MAX))
      .default(AI_REQUEST_PAGE_DEFAULT)
      .describe(
        `Rows per page, 1 to ${String(AI_REQUEST_PAGE_MAX)}; default ${String(AI_REQUEST_PAGE_DEFAULT)}`,
      ),
    cursor: z
      .string()
      .min(1)
      .max(400)
      .optional()
      .describe("The previous page's next_cursor, with the same filters; opaque"),
  })
  .refine((q) => q.step_seq === undefined || q.run_id !== undefined, {
    error: 'step_seq needs run_id',
    path: ['step_seq'],
  });
export type AiRequestListQuery = z.infer<typeof AiRequestListQuery>;

/** One gateway call, never its prompt or answer text. */
export const AiRequestEntry = z.strictObject({
  id: z.string(),
  created_at: z.string().describe('UTC, with microseconds'),
  key_id: z.string().nullable().describe('The gateway virtual key that made the call'),
  route: z.string().nullable(),
  connection: z.string().nullable().describe('The upstream that answered or failed last'),
  model: z.string().nullable(),
  status: z.int(),
  error_code: z.string().nullable(),
  prompt_tokens: z.int().nullable(),
  completion_tokens: z.int().nullable(),
  cost_micros: z.string().regex(/^\d+$/).describe('Integer micro-dollars, as a string'),
  fallback: z.boolean(),
  cache_hit: z.boolean(),
  latency_ms: z.int(),
  trace_id: z.string().nullable(),
  otel_trace_id: z.string().nullable(),
  run_id: z.string().nullable().describe('The run whose step made the call, if any'),
  step_seq: z.int().nullable(),
  // REQ-529's columns; null on calls the gateway logged before it kept them.
  cache: z
    .enum(AI_REQUEST_CACHE)
    .nullable()
    .describe('hit: served from the cache; miss: looked up and not found; bypass: not looked up'),
  route_reason: z
    .string()
    .nullable()
    .describe('Why the gateway chose the route, when it chose it; null when the caller named it'),
  attempts: z.int().min(0).nullable().describe('Upstream calls started, fallbacks included'),
  charged_micros: z
    .string()
    .regex(/^\d+$/)
    .nullable()
    .describe('What the budget was charged, in integer micro-dollars as a string'),
  charge_status: z
    .enum(AI_REQUEST_CHARGE)
    .nullable()
    .describe(
      'none: no hold; settled: charged_micros was charged; expired: the hold lapsed first; failed: the settle failed',
    ),
  // REQ-570's column; null when the gateway is older than it.
  replayed: z
    .boolean()
    .nullable()
    .describe("Answered from the gateway's replay store for a retried step, with no upstream call"),
});
export type AiRequestEntry = z.infer<typeof AiRequestEntry>;

export const AiRequestList = z.strictObject({
  requests: z.array(AiRequestEntry),
  next_cursor: z.string().nullable(),
});
export type AiRequestList = z.infer<typeof AiRequestList>;

/** The gateway's prompt capture setting (REQ-419, REQ-424). */
export const AiCapture = z.strictObject({
  enabled: z.boolean().describe('Whether the gateway stores prompt and answer text'),
  retention_days: z.int().min(1).max(90).describe('Days stored text is kept'),
  updated_at: z
    .string()
    .nullable()
    .describe('UTC, with microseconds; null for a workspace that never changed it'),
});
export type AiCapture = z.infer<typeof AiCapture>;

/** `PUT /ai/capture` body: either field or both; one left out keeps its value. */
export const AiCaptureUpdate = z
  .strictObject({
    enabled: z.boolean().optional(),
    // The gateway keeps up to 90; Relay's policy is at most 30 (REQ-424).
    retention_days: z.int().min(1).max(30).optional().describe('1 to 30'),
  })
  .refine((b) => b.enabled !== undefined || b.retention_days !== undefined, {
    error: 'give enabled, retention_days or both',
  });
export type AiCaptureUpdate = z.infer<typeof AiCaptureUpdate>;

export const AiCaptureChange = z.strictObject({ before: AiCapture, after: AiCapture });
export type AiCaptureChange = z.infer<typeof AiCaptureChange>;

/** `DELETE /ai/capture` answer: whether a setting row was there to remove. */
export const AiCaptureRemoved = z.strictObject({ removed: z.boolean() });
export type AiCaptureRemoved = z.infer<typeof AiCaptureRemoved>;

export const AiRequestIdParams = z.strictObject({
  requestId: z.uuid().describe("The call's id from GET /ai/requests"),
});
export type AiRequestIdParams = z.infer<typeof AiRequestIdParams>;

/** One call's stored text, with `{"$secret": ...}` references already masked by the gateway. */
export const AiRequestContent = z.strictObject({
  request_id: z.string(),
  created_at: z.string().describe('UTC, with microseconds'),
  messages: z.array(z.strictObject({ role: z.string(), content: z.string() })),
  answer: z.string().nullable().describe('Null when no upstream answered'),
});
export type AiRequestContent = z.infer<typeof AiRequestContent>;
