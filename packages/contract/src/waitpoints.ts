import { z } from 'zod';
import { JsonObject, Timestamp } from './common.js';
import { jsonBytesUpTo } from './workflows.js';

/**
 * The engine's wait_event rules (REQ-284), repeated here because the console imports this
 * package and not the engine; an api test keeps the two equal.
 */
export const WAIT_EVENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const MAX_WAIT_EVENT_KEY_LENGTH = 256;
/** A delivered payload lands in the step's output and the trace, so it stays small. */
export const WAIT_EVENT_PAYLOAD_MAX_BYTES = 64 * 1_024;
/** The most runs one delivery wakes; the rest stay pending for the next call. */
export const MAX_WAIT_EVENT_DELIVERIES = 100;

export const WAITPOINT_STATUSES = ['pending', 'received', 'timed_out', 'closed'] as const;
export const WaitpointStatus = z.enum(WAITPOINT_STATUSES);

export const WaitEventPayload = JsonObject.refine(
  (v) => jsonBytesUpTo(v, WAIT_EVENT_PAYLOAD_MAX_BYTES) <= WAIT_EVENT_PAYLOAD_MAX_BYTES,
  { error: `payload is at most ${String(WAIT_EVENT_PAYLOAD_MAX_BYTES)} bytes of JSON` },
).describe('Becomes the wait_event step output payload');

/** POST /wait-events: every run waiting on this event and key, up to the delivery cap. */
export const WaitEventRequest = z.strictObject({
  name: z.string().regex(WAIT_EVENT_NAME_PATTERN).describe('The wait_event node event param'),
  key: z
    .string()
    .min(1)
    .max(MAX_WAIT_EVENT_KEY_LENGTH)
    .describe('The resolved key of the waiting step, for example an order id'),
  payload: WaitEventPayload.optional(),
});

export const DeliveredWaitpoint = z.strictObject({
  waitpoint_id: z.string(),
  run_id: z.string(),
});

/** An empty list is a 200: nothing was waiting, or every match had timed out. */
export const WaitEventResponse = z.strictObject({
  delivered: z.array(DeliveredWaitpoint),
  /** True when the cap cut the delivery short; call again to wake the rest. */
  truncated: z.boolean(),
});

export const WaitpointParams = z.strictObject({ waitpointId: z.string().min(1) });

/** POST /waitpoints/{id}/complete: the body is optional, like a decision's. */
export const CompleteWaitpointRequest = z
  .strictObject({ payload: WaitEventPayload.optional() })
  .nullish();

export const Waitpoint = z.strictObject({
  id: z.string(),
  run_id: z.string(),
  node_id: z.string(),
  step_seq: z.int().positive(),
  event: z.string(),
  key: z.string(),
  status: WaitpointStatus,
  deadline_at: Timestamp,
  settled_at: Timestamp.nullable(),
  created_at: Timestamp,
});

export type WaitEventRequest = z.infer<typeof WaitEventRequest>;
export type WaitEventResponse = z.infer<typeof WaitEventResponse>;
export type DeliveredWaitpoint = z.infer<typeof DeliveredWaitpoint>;
export type WaitpointParams = z.infer<typeof WaitpointParams>;
export type CompleteWaitpointRequest = z.infer<typeof CompleteWaitpointRequest>;
export type Waitpoint = z.infer<typeof Waitpoint>;
export type WaitpointStatus = z.infer<typeof WaitpointStatus>;
