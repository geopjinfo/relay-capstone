import {
  positionOf,
  type EventStreams,
  type RunEventPosition,
  type StreamRequest,
} from '../services/event-stream-service.js';

/** SSE `/events` (REQ-235): the stream service behind the route. */
export interface EventController {
  /** The position a Last-Event-ID names; null when it isn't an event id. */
  parseLastEventId(raw: string): RunEventPosition | null;
  hasRoom(): boolean;
  open(req: StreamRequest): Promise<(() => void) | null>;
  closeAll(): Promise<void>;
}

export function createEventController(streams: EventStreams): EventController {
  return {
    parseLastEventId: positionOf,
    hasRoom: () => streams.hasRoom(),
    open: (req) => streams.open(req),
    closeAll: () => streams.closeAll(),
  };
}
