import type { EventBus, EventReference, RunEventPosition } from '@relay/platform';
import type { RedisConnection } from './connection.js';

/** Turns an event into JSON and back; decode returns null for anything it doesn't trust. */
export interface EventCodec<E> {
  encode(event: E): unknown;
  decode(raw: unknown): E | null;
}

export interface RedisEventBusOptions<E extends EventReference> {
  /** The Postgres feed: the source of truth and the fallback for every read. */
  readonly source: EventBus<E>;
  readonly publisher: RedisConnection;
  /** A second connection: a subscribed client can't run other commands. */
  readonly subscriber: RedisConnection;
  readonly codec: EventCodec<E>;
  /** Unique per api process; the lease holder's name. */
  readonly instanceId: string;
  /** The tail interval, as the Postgres stream's poll. */
  readonly pollMs: number;
  readonly keyPrefix?: string;
  readonly leaseMs?: number;
  /** A reader with no signal for this long reads Postgres. */
  readonly staleMs?: number;
  readonly bufferSize?: number;
  readonly commandTimeoutMs?: number;
  readonly now?: () => number;
  readonly log: { warn(obj: object, msg: string): void; info(obj: object, msg: string): void };
  /** Called once per tail read the buffer couldn't serve. */
  readonly onFallback?: () => void;
}

export interface RedisEventBus<E extends EventReference> extends EventBus<E> {
  /** Never throws: while Redis is down the bus reads Postgres and keeps trying. */
  start(): void;
  stop(): Promise<void>;
}

export const DEFAULT_EVENT_KEY_PREFIX = 'relay:events:';
const PAGE = 500;
const MAX_PAGES_PER_TICK = 4;

// Renews the lease if we hold it, takes it if nobody does.
const LEASE = `
local holder = redis.call('GET', KEYS[1])
if holder == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if not holder then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0
`;

// Drops the lease only if we still hold it.
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

type Message =
  | { readonly kind: 'event'; readonly prev: RunEventPosition; readonly event: unknown }
  | { readonly kind: 'head'; readonly head: RunEventPosition };

const same = (a: RunEventPosition, b: RunEventPosition): boolean =>
  a.xactId === b.xactId && a.eventId === b.eventId;

/**
 * REQ-587a: one api replica holds a Redis lease and tails the Postgres feed, publishing each event
 * with the position before it, then the tail position. Every replica keeps the contiguous run of
 * events it heard and serves the stream's tail reads from it. A gap, a silent leader or a lost
 * subscription sends reads back to Postgres, so a lost message costs a query, never an event.
 */
export function createRedisEventBus<E extends EventReference>(
  opts: RedisEventBusOptions<E>,
): RedisEventBus<E> {
  const prefix = opts.keyPrefix ?? DEFAULT_EVENT_KEY_PREFIX;
  const channel = `${prefix}feed`;
  const leaseKey = `${prefix}leader`;
  const cursorKey = `${prefix}cursor`;
  const leaseMs = opts.leaseMs ?? Math.max(5 * opts.pollMs, 5_000);
  const staleMs = opts.staleMs ?? 3 * opts.pollMs + 1_000;
  // Past this, every reader has gone stale and reads Postgres, so a new holder starts at the head
  // instead of publishing a backlog nobody is waiting on.
  const cursorTtlMs = Math.max(60_000, 10 * leaseMs);
  const bufferSize = opts.bufferSize ?? 4_096;
  const now = opts.now ?? Date.now;
  const redis = opts.publisher.withCommandOptions({
    timeout: opts.commandTimeoutMs ?? 1_000,
    rejectInFlight: true,
  });

  // The run of events heard without a gap, after `base`.
  let base: RunEventPosition | null = null;
  let events: E[] = [];
  let heardAt = Number.NEGATIVE_INFINITY;
  // The furthest event a Postgres read handed out. Until the buffer reaches it, reads stay on
  // Postgres, so a reader never sees the feed step back to an older view.
  let ahead: RunEventPosition | null = null;

  let leading = false;
  let tail: RunEventPosition | null = null;
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<void> = Promise.resolve();
  let stopped = true;
  let subscribed: Promise<void> | null = null;

  const last = (): RunEventPosition | null => events.at(-1)?.position ?? base;
  const fresh = (): boolean => {
    const end = last();
    if (end === null || !opts.subscriber.isReady || now() - heardAt > staleMs) return false;
    if (ahead !== null && compare(end, ahead) < 0) return false;
    ahead = null;
    return true;
  };

  /** Where the events after `position` start in the buffer, or -1 if it doesn't hold them. */
  function indexAfter(position: RunEventPosition): number {
    if (base !== null && same(base, position)) return 0;
    const i = events.findIndex((e) => same(e.position, position));
    return i < 0 ? -1 : i + 1;
  }

  function restart(from: RunEventPosition, first: E[]): void {
    base = from;
    events = first;
  }

  function hear(message: Message): void {
    const end = last();
    if (message.kind === 'head') {
      if (end === null || !same(end, message.head)) restart(message.head, []);
      heardAt = now();
      return;
    }
    const event = opts.codec.decode(message.event);
    if (event === null) {
      opts.log.warn({}, 'event feed message refused; reading Postgres until the next one');
      base = null;
      events = [];
      return;
    }
    // The feed only moves forward; anything else is a stale or forged message.
    if (compare(event.position, message.prev) <= 0) {
      opts.log.warn({}, 'event feed message refused; reading Postgres until the next one');
      base = null;
      events = [];
      return;
    }
    if (end !== null && same(end, message.prev)) {
      events.push(event);
      if (events.length > bufferSize) base = events.shift()?.position ?? base;
    } else if (!events.some((e) => same(e.position, event.position))) {
      restart(message.prev, [event]);
    }
    heardAt = now();
  }

  function onMessage(raw: string): void {
    const message = parse(raw);
    if (message === null) {
      opts.log.warn({}, 'event feed message refused; reading Postgres until the next one');
      base = null;
      events = [];
      return;
    }
    hear(message);
  }

  // Retried every tick until it holds: node-redis resubscribes by itself only after a reconnect.
  // One attempt at a time, so two never add two listeners; a failed one is tried again.
  function subscribe(): Promise<void> {
    subscribed ??= opts.subscriber.subscribe(channel, onMessage).catch((err: unknown) => {
      subscribed = null;
      throw err;
    });
    return subscribed;
  }

  const holdLease = async (): Promise<boolean> =>
    (await redis.eval(LEASE, {
      keys: [leaseKey],
      arguments: [opts.instanceId, String(leaseMs)],
    })) === 1;

  async function lead(): Promise<void> {
    await subscribe();
    if (!(await holdLease())) {
      if (leading) opts.log.info({}, 'event feed lease lost; following');
      leading = false;
      tail = null;
      return;
    }
    if (!leading) opts.log.info({}, 'event feed lease taken; tailing Postgres for every replica');
    leading = true;
    // Resume where the last leader stopped, so a handover publishes every event once.
    tail ??= parsePosition(await redis.get(cursorKey)) ?? (await opts.source.head());
    // A few pages a tick, each renewing the lease and saving the cursor, so a backlog never
    // outlives the lease and a crash mid-backlog loses at most a page.
    for (let pages = 0; pages < MAX_PAGES_PER_TICK; pages += 1) {
      if (pages > 0 && !(await holdLease())) {
        // Another replica took over mid-backlog; it resumes from the cursor saved above.
        opts.log.warn(
          { instance_id: opts.instanceId, pages_published: pages },
          'event feed lease lost mid-backlog; following',
        );
        leading = false;
        tail = null;
        return;
      }
      const page = await opts.source.after(tail, PAGE);
      for (const event of page) {
        await redis.publish(
          channel,
          JSON.stringify({ kind: 'event', prev: tail, event: opts.codec.encode(event) }),
        );
        tail = event.position;
      }
      await redis.set(cursorKey, JSON.stringify(tail), {
        expiration: { type: 'PX', value: cursorTtlMs },
      });
      if (page.length < PAGE) break;
    }
    await redis.publish(channel, JSON.stringify({ kind: 'head', head: tail }));
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      ticking = lead()
        .catch((err: unknown) => {
          opts.log.warn({ err }, 'event feed tail failed; replicas read Postgres meanwhile');
        })
        .finally(schedule);
    }, opts.pollMs);
  }

  return {
    // A stream starts where Postgres is now; the buffer can trail it by a tick.
    head: () => opts.source.head(),
    after: async (position, limit) => {
      const at = fresh() ? indexAfter(position) : -1;
      if (at >= 0) return events.slice(at, at + limit);
      opts.onFallback?.();
      const page = await opts.source.after(position, limit);
      const end = page.at(-1)?.position;
      if (end !== undefined && (ahead === null || compare(end, ahead) > 0)) ahead = end;
      return page;
    },
    // Replay and resume checks are per workspace and rare: Postgres answers them.
    replay: (position, limit) => opts.source.replay(position, limit),
    exists: (position) => opts.source.exists(position),
    start() {
      stopped = false;
      subscribe().catch((err: unknown) => {
        opts.log.warn({ err }, 'event feed subscribe failed; replicas read Postgres meanwhile');
      });
      schedule();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await ticking;
      if (leading) {
        // Not fatal: the lease lapses on its own, after leaseMs.
        await redis
          .eval(RELEASE, { keys: [leaseKey], arguments: [opts.instanceId] })
          .catch((err: unknown) => {
            opts.log.warn({ err }, 'event feed lease not handed back; it lapses on its own');
          });
      }
      leading = false;
    },
  };
}

/** Feed order: by transaction id, then event id, both 64-bit decimal strings. */
function compare(a: RunEventPosition, b: RunEventPosition): number {
  const x = BigInt(a.xactId) - BigInt(b.xactId);
  const y = x === 0n ? BigInt(a.eventId) - BigInt(b.eventId) : x;
  return y === 0n ? 0 : y < 0n ? -1 : 1;
}

function parsePosition(raw: unknown): RunEventPosition | null {
  const value: unknown = typeof raw === 'string' ? safeJson(raw) : raw;
  if (typeof value !== 'object' || value === null) return null;
  const xactId: unknown = Reflect.get(value, 'xactId');
  const eventId: unknown = Reflect.get(value, 'eventId');
  return typeof xactId === 'string' &&
    typeof eventId === 'string' &&
    /^\d{1,20}$/.test(xactId) &&
    /^\d{1,20}$/.test(eventId)
    ? { xactId, eventId }
    : null;
}

function parse(raw: string): Message | null {
  const value = safeJson(raw);
  if (typeof value !== 'object' || value === null) return null;
  const kind: unknown = Reflect.get(value, 'kind');
  if (kind === 'head') {
    const head = parsePosition(Reflect.get(value, 'head'));
    return head === null ? null : { kind: 'head', head };
  }
  if (kind === 'event') {
    const prev = parsePosition(Reflect.get(value, 'prev'));
    const event: unknown = Reflect.get(value, 'event');
    return prev === null ? null : { kind: 'event', prev, event };
  }
  return null;
}

function safeJson(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(raw);
    return value;
  } catch {
    return undefined;
  }
}
