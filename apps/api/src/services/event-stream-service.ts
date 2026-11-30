import type { RunEventMessage } from '@relay/contract';
import type { RunEvent, RunEventPosition } from '@relay/db';

export type { RunEventPosition } from '@relay/db';

/**
 * Live run events for SSE (REQ-235 part two, D-337). One tail per api process reads the change
 * feed from its head and hands each event to the open streams of its workspace; a stream that
 * resumes from a position first replays from the database, in its own workspace only, and then
 * joins the tail without a gap or a repeat.
 */

/** Total order on feed positions: transaction id, then event id. */
export function comparePositions(a: RunEventPosition, b: RunEventPosition): number {
  const ax = BigInt(a.xactId);
  const bx = BigInt(b.xactId);
  if (ax !== bx) return ax < bx ? -1 : 1;
  const ai = BigInt(a.eventId);
  const bi = BigInt(b.eventId);
  return ai === bi ? 0 : ai < bi ? -1 : 1;
}

/** `<xact>-<id>`, the SSE event id. */
export const eventIdOf = (p: RunEventPosition): string => `${p.xactId}-${p.eventId}`;

/** The position an event id names; null when it isn't one. */
export function positionOf(id: string): RunEventPosition | null {
  const m = /^([0-9]{1,20})-([0-9]{1,20})$/.exec(id);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  return { xactId: m[1], eventId: m[2] };
}

export function toMessage(e: RunEvent): RunEventMessage {
  return {
    run_id: e.runId,
    workflow_id: e.workflowId,
    seq: e.seq,
    from_status: e.fromStatus,
    to_status: e.toStatus,
    current_node_id: e.currentNodeId,
    error_code: e.errorCode,
    at: e.createdAt.toISOString(),
  };
}

/** One SSE frame. */
export function frame(event: string, data: unknown, id?: string): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface EventSink {
  /** Writes a chunk; false when the client is gone or too far behind to keep. */
  write(chunk: string): boolean;
  /** Ends the response. */
  end(): void;
}

export interface StreamRequest {
  readonly workspaceId: string;
  /** Resume after this position; null starts live. */
  readonly from: RunEventPosition | null;
  readonly runId?: string;
  readonly workflowId?: string;
  readonly sink: EventSink;
  /** The caller's credential, checked again every `recheckMs`; false ends the stream. */
  readonly recheck: () => Promise<boolean>;
}

export interface EventStreamOptions {
  /** Every workspace: the tail. */
  readonly after: (position: RunEventPosition, limit: number) => Promise<RunEvent[]>;
  readonly head: () => Promise<RunEventPosition>;
  /** The request's workspace only: replay. */
  readonly replay: (position: RunEventPosition, limit: number) => Promise<RunEvent[]>;
  readonly pollMs: number;
  readonly maxStreams: number;
  /** Replay at most this many events; past it the stream says `reset` and goes live. */
  readonly maxReplay: number;
  readonly heartbeatMs: number;
  readonly recheckMs: number;
  readonly log: { warn(obj: object, msg: string): void };
}

export interface EventStreams {
  /**
   * Starts a stream, replaying first when it resumes; returns the function that ends it (the
   * client went away), or null when the process is at `maxStreams` or shutting down.
   */
  open(req: StreamRequest): Promise<(() => void) | null>;
  /** Whether another stream fits now. */
  hasRoom(): boolean;
  /** Ends every stream and stops the tail: shutdown. */
  closeAll(): Promise<void>;
}

const PAGE = 500;

interface Stream {
  readonly req: StreamRequest;
  last: RunEventPosition | null;
  /** Tail events that arrived while replay ran. */
  buffer: RunEvent[] | null;
  timers: NodeJS.Timeout[];
  closed: boolean;
}

export function createEventStreams(opts: EventStreamOptions): EventStreams {
  const streams = new Set<Stream>();
  let position: RunEventPosition | null = null;
  let tailTimer: NodeJS.Timeout | undefined;
  let tailing: Promise<void> = Promise.resolve();
  let stopped = false;

  function close(s: Stream): void {
    if (s.closed) return;
    s.closed = true;
    for (const t of s.timers) clearInterval(t);
    streams.delete(s);
    s.req.sink.end();
    if (streams.size === 0) stopTail();
  }

  function deliver(s: Stream, e: RunEvent): void {
    if (s.closed) return;
    if (s.last !== null && comparePositions(e.position, s.last) <= 0) return;
    s.last = e.position;
    if (s.req.runId !== undefined && e.runId !== s.req.runId) return;
    if (s.req.workflowId !== undefined && e.workflowId !== s.req.workflowId) return;
    // A client that stops reading is dropped rather than buffered without bound.
    if (!s.req.sink.write(frame('run', toMessage(e), eventIdOf(e.position)))) close(s);
  }

  async function poll(): Promise<void> {
    if (position === null) position = await opts.head();
    for (;;) {
      const batch = await opts.after(position, PAGE);
      for (const e of batch) {
        for (const s of streams) {
          if (s.req.workspaceId !== e.workspaceId) continue;
          if (s.buffer !== null) s.buffer.push(e);
          else deliver(s, e);
        }
      }
      const last = batch.at(-1);
      if (last !== undefined) position = last.position;
      if (batch.length < PAGE) return;
    }
  }

  function scheduleTail(): void {
    if (stopped || streams.size === 0) return;
    tailTimer = setTimeout(() => {
      tailing = poll().then(
        () => {
          scheduleTail();
        },
        (err: unknown) => {
          opts.log.warn({ err }, 'event stream tail failed');
          scheduleTail();
        },
      );
    }, opts.pollMs);
  }

  function stopTail(): void {
    clearTimeout(tailTimer);
    tailTimer = undefined;
    // The next first stream starts again at the head, so an idle process reads nothing.
    position = null;
  }

  async function replay(s: Stream, from: RunEventPosition): Promise<void> {
    let at = from;
    let sent = 0;
    for (;;) {
      const page = await opts.replay(at, PAGE);
      for (const e of page) deliver(s, e);
      sent += page.length;
      const last = page.at(-1);
      if (last === undefined || page.length < PAGE) return;
      at = last.position;
      if (sent >= opts.maxReplay) {
        // Too far behind to catch up event by event: the client refetches state instead.
        if (!s.req.sink.write(frame('reset', { reason: 'replay_limit' }))) close(s);
        s.last = null;
        return;
      }
    }
  }

  return {
    async open(req) {
      if (stopped || streams.size >= opts.maxStreams) return null;
      const s: Stream = { req, last: req.from, buffer: [], timers: [], closed: false };
      streams.add(s);
      // The tail first, so nothing that commits during replay is missed; replay then fills
      // what came before, and positions drop whatever both saw.
      if (tailTimer === undefined) {
        try {
          if (position === null) position = await opts.head();
        } catch (err) {
          close(s);
          throw err;
        }
        scheduleTail();
      }
      if (req.from !== null) {
        try {
          await replay(s, req.from);
        } catch (err) {
          close(s);
          throw err;
        }
      }
      const pending = s.buffer ?? [];
      s.buffer = null;
      for (const e of pending) deliver(s, e);
      s.timers.push(
        setInterval(() => {
          if (!req.sink.write(': ping\n\n')) close(s);
        }, opts.heartbeatMs),
        setInterval(() => {
          req.recheck().then(
            (ok) => {
              if (ok) return;
              req.sink.write(frame('revoked', {}));
              close(s);
            },
            (err: unknown) => {
              // A database blip doesn't end the stream; the next check decides.
              opts.log.warn({ err }, 'event stream principal check failed');
            },
          );
        }, opts.recheckMs),
      );
      return () => {
        close(s);
      };
    },
    hasRoom: () => !stopped && streams.size < opts.maxStreams,
    async closeAll() {
      stopped = true;
      for (const s of [...streams]) close(s);
      stopTail();
      await tailing.catch(() => undefined);
    },
  };
}
