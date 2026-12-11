import type { RunEventMessage } from '@relay/contract';
import type { RunStatus } from '@relay/engine';
import type { EventBus, RunEvent as PlatformRunEvent, RunEventPosition } from '@relay/platform';
import { detached } from '../observability/tracing.js';

export type { RunEventPosition } from '@relay/platform';
type RunEvent = PlatformRunEvent<RunStatus>;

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

const XID8_MAX = 2n ** 64n - 1n;
const BIGINT_MAX = 2n ** 63n - 1n;

/** The position an event id names; null when it isn't one, or is out of the columns' range. */
export function positionOf(id: string): RunEventPosition | null {
  const m = /^([0-9]{1,20})-([0-9]{1,20})$/.exec(id);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  if (BigInt(m[1]) > XID8_MAX || BigInt(m[2]) > BIGINT_MAX) return null;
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
  /** Writes a chunk; false when the client is gone. */
  write(chunk: string): boolean;
  /** Bytes written but not yet sent. */
  unsent(): number;
  /** Resolves once the unsent bytes have gone out, or the client has. */
  drained(): Promise<void>;
  /** Ends the response. */
  end(): void;
}

export interface StreamRequest {
  readonly workspaceId: string;
  /** Who is asking (a key, a session, the demo token): the per-caller cap counts by it. */
  readonly principal: string;
  /** Resume after this position; null starts live. */
  readonly from: RunEventPosition | null;
  readonly runId?: string;
  readonly workflowId?: string;
  /** The caller's credential, checked again every `recheckMs`; false ends the stream. */
  readonly recheck: () => Promise<boolean>;
}

/** A stream that has its slot and is collecting the tail, before any byte is sent. */
export interface PendingStream {
  /** Sends the replay, if any, then live events, until the client or the server ends it. */
  run(sink: EventSink): Promise<void>;
  /** Gives the slot back: the client left, or the response failed. */
  close(): void;
}

export type StartResult =
  | { readonly ok: true; readonly stream: PendingStream }
  | { readonly ok: false; readonly reason: 'full' | 'caller_full' };

export interface EventStreamOptions extends EventBus<RunEvent> {
  readonly pollMs: number;
  readonly maxStreams: number;
  /** Streams one caller may hold, so one key can't take every slot. */
  readonly maxPerCaller: number;
  /** Replay at most this many events; past it the stream says `reset` and goes live. */
  readonly maxReplay: number;
  /** A live client this far behind is dropped rather than buffered without bound. */
  readonly maxUnsentBytes: number;
  readonly heartbeatMs: number;
  readonly recheckMs: number;
  readonly log: { warn(obj: object, msg: string): void };
}

export interface EventStreams {
  /**
   * Takes a slot, makes sure the tail runs and checks the resume point, before the response
   * starts, so a full process or a database outage can still answer 429 or 503. Throws on a
   * database error.
   */
  start(req: StreamRequest): Promise<StartResult>;
  /** Ends every stream and stops the tail: shutdown. */
  closeAll(): Promise<void>;
}

const PAGE = 500;

interface Stream {
  readonly req: StreamRequest;
  sink: EventSink | null;
  last: RunEventPosition | null;
  /** Tail events that arrived before the stream went live. */
  buffer: RunEvent[] | null;
  /** The resume point is gone or unknown: tell the client to refetch, then go live. */
  reset: boolean;
  timers: NodeJS.Timeout[];
  closed: boolean;
}

export function createEventStreams(opts: EventStreamOptions): EventStreams {
  const streams = new Set<Stream>();
  let stopped = false;
  // Every stream of a workspace gets the same tail object, so its frame is built once: 5,000
  // streams paying a stringify each halved worker throughput in the scale benchmark (E-024).
  const frames = new WeakMap<RunEvent, string>();
  const runFrame = (e: RunEvent): string => {
    let text = frames.get(e);
    if (text === undefined) {
      text = frame('run', toMessage(e), eventIdOf(e.position));
      frames.set(e, text);
    }
    return text;
  };

  // The tail. `generation` changes whenever it stops, so a poll from an older run neither
  // moves the position nor schedules itself again.
  let generation = 0;
  let starting: Promise<void> | null = null;
  let position: RunEventPosition | null = null;
  let tailTimer: NodeJS.Timeout | undefined;
  let tailing: Promise<void> = Promise.resolve();

  function ensureTail(): Promise<void> {
    if (starting !== null) return starting;
    const gen = generation;
    const begun = opts.head().then((h) => {
      if (gen !== generation) return;
      position = h;
      schedule(gen);
    });
    starting = begun.catch((err: unknown) => {
      if (gen === generation) starting = null;
      throw err;
    });
    return starting;
  }

  function stopTail(): void {
    generation += 1;
    starting = null;
    position = null;
    clearTimeout(tailTimer);
    tailTimer = undefined;
  }

  function schedule(gen: number): void {
    if (stopped || gen !== generation) return;
    // Detached: the timer chain started inside the first subscriber's request and would keep
    // its trace context, hanging a database span per poll off that request (REQ-274, D-331).
    tailTimer = setTimeout(
      detached(() => {
        tailing = poll(gen).then(
          () => {
            schedule(gen);
          },
          (err: unknown) => {
            opts.log.warn({ err }, 'event stream tail failed');
            schedule(gen);
          },
        );
      }),
      opts.pollMs,
    );
  }

  async function poll(gen: number): Promise<void> {
    for (;;) {
      if (gen !== generation || position === null) return;
      const batch = await opts.after(position, PAGE);
      if (gen !== generation) return;
      const byWorkspace = new Map<string, RunEvent[]>();
      for (const e of batch) {
        const list = byWorkspace.get(e.workspaceId);
        if (list === undefined) byWorkspace.set(e.workspaceId, [e]);
        else list.push(e);
      }
      for (const s of streams) {
        const mine = byWorkspace.get(s.req.workspaceId);
        if (mine === undefined) continue;
        if (s.buffer !== null) s.buffer.push(...mine);
        else deliver(s, mine, true);
      }
      const last = batch.at(-1);
      if (last !== undefined) position = last.position;
      if (batch.length < PAGE) return;
    }
  }

  // A stream can close during any await (the client left, shutdown); read it through a call so
  // the check isn't narrowed away.
  const isClosed = (s: Stream): boolean => s.closed;

  function close(s: Stream): void {
    if (s.closed) return;
    s.closed = true;
    for (const t of s.timers) clearInterval(t);
    s.timers = [];
    streams.delete(s);
    s.sink?.end();
    if (streams.size === 0) stopTail();
  }

  /**
   * Writes the events that are new to this stream and pass its filters, in one write: a poll's
   * whole batch costs each stream one socket write rather than one per event.
   */
  function deliver(s: Stream, events: readonly RunEvent[], live: boolean): void {
    const sink = s.sink;
    if (s.closed || sink === null) return;
    let chunk = '';
    for (const e of events) {
      if (s.last !== null && comparePositions(e.position, s.last) <= 0) continue;
      s.last = e.position;
      if (s.req.runId !== undefined && e.runId !== s.req.runId) continue;
      if (s.req.workflowId !== undefined && e.workflowId !== s.req.workflowId) continue;
      chunk += runFrame(e);
    }
    if (chunk === '') return;
    if (!sink.write(chunk)) {
      close(s);
      return;
    }
    // Replay waits for the socket instead; only a live client is judged by its backlog.
    if (live && sink.unsent() > opts.maxUnsentBytes) close(s);
  }

  async function replay(s: Stream, sink: EventSink, from: RunEventPosition): Promise<void> {
    let at = from;
    let sent = 0;
    for (;;) {
      const page = await opts.replay(at, PAGE);
      deliver(s, page, false);
      if (isClosed(s)) return;
      await sink.drained();
      if (isClosed(s)) return;
      sent += page.length;
      const last = page.at(-1);
      if (last === undefined || page.length < PAGE) return;
      at = last.position;
      if (sent >= opts.maxReplay) {
        // Too far behind to catch up event by event: the client refetches state. `last`
        // stays, so tail events already replayed aren't sent twice.
        if (!sink.write(frame('reset', { reason: 'replay_limit' }))) close(s);
        return;
      }
    }
  }

  function startTimers(s: Stream, sink: EventSink): void {
    // A heartbeat right away lets a client trust the feed now, not one interval later; a proxy
    // that buffers the body holds this back too, so the client keeps polling (REQ-253b).
    if (!sink.write(': ping\n\n')) {
      close(s);
      return;
    }
    let checking = false;
    s.timers.push(
      setInterval(() => {
        if (!sink.write(': ping\n\n')) close(s);
      }, opts.heartbeatMs),
      // Detached for the same reason: a stream can stay open for hours.
      setInterval(
        detached(() => {
          // One check at a time, however slow the database is.
          if (checking) return;
          checking = true;
          s.req.recheck().then(
            (ok) => {
              checking = false;
              if (ok || s.closed) return;
              sink.write(frame('revoked', {}));
              close(s);
            },
            (err: unknown) => {
              checking = false;
              // A database blip doesn't end the stream; the next check decides.
              opts.log.warn({ err }, 'event stream principal check failed');
            },
          );
        }),
        opts.recheckMs,
      ),
    );
  }

  return {
    async start(req) {
      if (stopped || streams.size >= opts.maxStreams) return { ok: false, reason: 'full' };
      let mine = 0;
      for (const s of streams) if (s.req.principal === req.principal) mine += 1;
      if (mine >= opts.maxPerCaller) return { ok: false, reason: 'caller_full' };
      // The slot and the buffer first, so nothing the tail reads from here on is missed.
      const s: Stream = {
        req,
        sink: null,
        last: req.from,
        buffer: [],
        reset: false,
        timers: [],
        closed: false,
      };
      streams.add(s);
      try {
        await ensureTail();
        if (req.from !== null && !(await opts.exists(req.from))) {
          // Purged by retention, another workspace's, or never written: replaying from it
          // would skip events silently (or, for an id from the future, drop every new one).
          s.reset = true;
          s.last = null;
        }
      } catch (err) {
        close(s);
        throw err;
      }
      return {
        ok: true,
        stream: {
          async run(sink) {
            if (s.closed) {
              sink.end();
              return;
            }
            s.sink = sink;
            if (s.reset) {
              if (!sink.write(frame('reset', { reason: 'unknown_last_event_id' }))) close(s);
            } else if (req.from !== null) {
              try {
                await replay(s, sink, req.from);
              } catch (err) {
                close(s);
                throw err;
              }
            }
            // Closed during replay (the client left, or shutdown): no timers, no tail.
            if (isClosed(s)) return;
            const pending = s.buffer ?? [];
            s.buffer = null;
            deliver(s, pending, true);
            if (isClosed(s)) return;
            startTimers(s, sink);
          },
          close: () => {
            close(s);
          },
        },
      };
    },
    async closeAll() {
      stopped = true;
      for (const s of [...streams]) close(s);
      stopTail();
      await tailing.catch(() => undefined);
    },
  };
}
