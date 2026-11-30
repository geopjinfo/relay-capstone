import {
  positionOf,
  type EventStreams,
  type RunEventPosition,
  type StartResult,
  type StreamRequest,
} from '../services/event-stream-service.js';

export type { EventSink } from '../services/event-stream-service.js';

/** SSE `/events` (REQ-235): the stream service behind the route. */
export interface EventController {
  /** The position a Last-Event-ID names; null when it isn't an event id. */
  parseLastEventId(raw: string): RunEventPosition | null;
  start(req: StreamRequest): Promise<StartResult>;
  closeAll(): Promise<void>;
}

export function createEventController(streams: EventStreams): EventController {
  return {
    parseLastEventId: positionOf,
    start: (req) => streams.start(req),
    closeAll: () => streams.closeAll(),
  };
}
