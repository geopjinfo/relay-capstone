import { z } from 'zod';
import { RunStatusSchema } from './runs.js';

/**
 * A change feed position as an SSE event id (REQ-235): the writing transaction's id and the
 * event's id, both decimal. Opaque to clients, who only send it back as `Last-Event-ID`.
 */
export const EVENT_ID_PATTERN = /^[0-9]{1,20}-[0-9]{1,20}$/;
export const EventId = z.string().regex(EVENT_ID_PATTERN);

/** `GET /events`: optional filters, and the position to resume after for clients that can't set the header. */
export const EventsQuery = z.strictObject({
  run_id: z.string().min(1).max(100).optional().describe('Only this run'),
  workflow_id: z.string().min(1).max(100).optional().describe('Only runs of this workflow'),
  last_event_id: EventId.optional().describe(
    'Resume after this event id; the Last-Event-ID header wins when both are sent',
  ),
});
export type EventsQuery = z.infer<typeof EventsQuery>;

/** The `data` of an `event: run` message: one run status change. */
export const RunEventMessage = z.strictObject({
  run_id: z.string(),
  workflow_id: z.string(),
  seq: z.int().positive().describe("1 for the run's creation, then one more per status change"),
  from_status: RunStatusSchema.nullable(),
  to_status: RunStatusSchema,
  current_node_id: z.string().nullable(),
  error_code: z.string().nullable(),
  at: z.iso.datetime().describe('When the change was written'),
});
export type RunEventMessage = z.infer<typeof RunEventMessage>;

/** The stream's message types: `run`, `reset` (replay was cut short, refetch state), `revoked`. */
export const EVENT_TYPES = ['run', 'reset', 'revoked'] as const;
