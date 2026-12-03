import { z } from 'zod';
import { EVENT_ID_PATTERN, RunEventMessage as StreamRunEventMessage } from './event-stream.js';

export { EVENT_ID_PATTERN } from './event-stream.js';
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
export const RunEventMessage = z.strictObject(StreamRunEventMessage.shape);
export type RunEventMessage = z.infer<typeof RunEventMessage>;

/** The stream's message types: `run`, `reset` (replay was cut short, refetch state), `revoked`. */
export const EVENT_TYPES = ['run', 'reset', 'revoked'] as const;
