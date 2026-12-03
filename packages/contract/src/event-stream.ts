import * as z from 'zod/mini';
import { RUN_STATUSES } from './run-statuses.js';

/**
 * A change feed position as an SSE event id (REQ-235): the writing transaction's id and the
 * event's id, both decimal. Opaque to clients, who only send it back as `Last-Event-ID`.
 */
export const EVENT_ID_PATTERN = /^[0-9]{1,20}-[0-9]{1,20}$/;
export const EventId = z.string().check(z.regex(EVENT_ID_PATTERN));

/** The console uses the Zod Mini entry point to validate SSE under its strict CSP. */
export const RunEventMessage = z.strictObject({
  run_id: z.string(),
  workflow_id: z.string(),
  seq: z
    .int()
    .check(z.positive(), z.describe("1 for the run's creation, then one more per status change")),
  from_status: z.nullable(z.enum(RUN_STATUSES)),
  to_status: z.enum(RUN_STATUSES),
  current_node_id: z.nullable(z.string()),
  error_code: z.nullable(z.string()),
  at: z.iso.datetime().check(z.describe('When the change was written')),
});

export const RunEventReset = z.strictObject({
  reason: z.enum(['replay_limit', 'unknown_last_event_id']),
});

export const RUN_EVENT_SESSION_HEADER = 'x-relay-event-session';
export const RunEventSession = z.string().check(z.regex(/^[a-f0-9]{64}$/));

const RunEventTarget = z.pick(RunEventMessage, {
  run_id: true,
  workflow_id: true,
  from_status: true,
  to_status: true,
});
export type RunEventTarget = z.infer<typeof RunEventTarget>;

export const RunEventRelayMessage = z.union([
  z.enum(['hello', 'refresh', 'connecting', 'streaming', 'polling', 'signed-out']),
  z.strictObject({ id: EventId, event: RunEventTarget }),
]);
