import type { EventBus, EventReference, RunEventPosition } from '@relay/platform';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startValkey, type Valkey } from '../../../../test/harness/valkey.js';
import { closeRedis, openRedis, type RedisConnection } from '../../src/connection.js';
import { createRedisEventBus, type EventCodec, type RedisEventBus } from '../../src/event-bus.js';

const START: RunEventPosition = { xactId: '0', eventId: '0' };
const quiet = { warn: () => undefined, info: () => undefined };

/** An in-memory feed standing in for Postgres, counting the reads that reach it. */
function memoryFeed() {
  const log: EventReference[] = [];
  const after = vi.fn((position: RunEventPosition, limit: number) => {
    const i =
      position.eventId === '0'
        ? 0
        : log.findIndex((e) => e.position.eventId === position.eventId) + 1;
    return Promise.resolve(log.slice(i, i + limit));
  });
  const source: EventBus<EventReference> = {
    after,
    head: () => Promise.resolve(log.at(-1)?.position ?? START),
    replay: () => Promise.resolve([]),
    exists: () => Promise.resolve(false),
  };
  return {
    source,
    after,
    append(runId: string): EventReference {
      const n = String(log.length + 1);
      const event = {
        position: { xactId: n, eventId: n },
        workspaceId: 'ws_default',
        runId,
        workflowId: 'wf_x',
      };
      log.push(event);
      return event;
    },
  };
}

const codec: EventCodec<EventReference> = {
  encode: (e) => e,
  decode: (raw) => {
    if (typeof raw !== 'object' || raw === null) return null;
    const runId: unknown = Reflect.get(raw, 'runId');
    const position: unknown = Reflect.get(raw, 'position');
    if (typeof runId !== 'string' || typeof position !== 'object' || position === null) return null;
    const xactId: unknown = Reflect.get(position, 'xactId');
    const eventId: unknown = Reflect.get(position, 'eventId');
    if (typeof xactId !== 'string' || typeof eventId !== 'string') return null;
    return { position: { xactId, eventId }, workspaceId: 'ws_default', runId, workflowId: 'wf_x' };
  },
};

let valkey: Valkey;
const clients: RedisConnection[] = [];
const buses: RedisEventBus<EventReference>[] = [];
let prefixN = 0;

async function connect(): Promise<RedisConnection> {
  const client = openRedis({ url: valkey.url, name: 'relay-test-feed', onError: () => undefined });
  clients.push(client);
  await vi.waitFor(() => {
    expect(client.isReady).toBe(true);
  });
  return client;
}

async function busFor(
  feed: ReturnType<typeof memoryFeed>,
  instanceId: string,
  keyPrefix: string,
  extra: { staleMs?: number; onFallback?: () => void } = {},
): Promise<RedisEventBus<EventReference>> {
  const bus = createRedisEventBus({
    source: feed.source,
    publisher: await connect(),
    subscriber: await connect(),
    codec,
    instanceId,
    pollMs: 50,
    leaseMs: 1_000,
    keyPrefix,
    log: quiet,
    ...extra,
  });
  buses.push(bus);
  bus.start();
  return bus;
}

/** Waits until the bus answers a read at the feed's start from what it heard. */
async function live(bus: RedisEventBus<EventReference>, fallbacks: ReturnType<typeof vi.fn>) {
  await vi.waitFor(async () => {
    fallbacks.mockClear();
    expect(await bus.after(START, 10)).toEqual([]);
    expect(fallbacks).not.toHaveBeenCalled();
  });
  fallbacks.mockClear();
}

beforeAll(async () => {
  valkey = await startValkey();
}, 120_000);

afterEach(async () => {
  await Promise.all(buses.splice(0).map((b) => b.stop()));
});

afterAll(async () => {
  for (const c of clients) closeRedis(c);
  await valkey.stop();
});

describe('Redis event feed fan-out', () => {
  it('REQ-587a: one lease holder tails Postgres and every replica serves tail reads from what it heard', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const one = await busFor(feed, 'api-1', prefix);
    const two = await busFor(feed, 'api-2', prefix);
    const appended = ['run_a', 'run_b', 'run_c'].map((id) => feed.append(id));

    const runIds = ['run_a', 'run_b', 'run_c'];
    await vi.waitFor(async () => {
      feed.after.mockClear();
      for (const bus of [one, two]) {
        expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(runIds);
      }
      // Served from what each replica heard, so neither read reached the source.
      expect(feed.after).not.toHaveBeenCalled();
    });
    feed.after.mockClear();
    for (const bus of [one, two]) {
      expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a', 'run_b', 'run_c']);
      expect((await bus.after(appended[0]?.position ?? START, 1)).map((e) => e.runId)).toEqual([
        'run_b',
      ]);
      expect(await bus.after(appended[2]?.position ?? START, 10)).toEqual([]);
    }
    // Only the lease holder's own tail reads reached the source, never a reader's.
    await new Promise((r) => setTimeout(r, 200));
    const reads = feed.after.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(12);
  });

  it('REQ-587a: a message lost in between sends readers of the gap to Postgres, so no event is missed', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', prefix, { onFallback: fallbacks });
    await live(bus, fallbacks);
    feed.append('run_a');
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    // A message the reader never saw: the next one names a predecessor it doesn't hold.
    const publisher = await connect();
    await publisher.publish(
      `${prefix}feed`,
      JSON.stringify({
        kind: 'event',
        prev: { xactId: '7', eventId: '7' },
        event: { position: { xactId: '8', eventId: '8' }, runId: 'run_ghost' },
      }),
    );
    await vi.waitFor(async () => {
      expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
      expect(fallbacks).toHaveBeenCalled();
    });
  });

  it('REQ-587a: with no lease holder publishing, readers go stale and read Postgres', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    await owner.set(`${prefix}leader`, 'api-gone', { expiration: { type: 'PX', value: 60_000 } });
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', prefix, { staleMs: 200, onFallback: fallbacks });
    feed.append('run_a');
    expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
    expect(fallbacks).toHaveBeenCalledTimes(1);
  });

  it('REQ-587a: a new lease holder resumes from the last published position, so readers see no gap', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const fallbacks = vi.fn();
    const leader = await busFor(feed, 'api-1', prefix);
    const reader = await busFor(feed, 'api-2', prefix, { onFallback: fallbacks });
    const a = feed.append('run_a');
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await reader.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    await leader.stop();
    feed.append('run_b');
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await reader.after(a.position, 10)).map((e) => e.runId)).toEqual(['run_b']);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    fallbacks.mockClear();
    expect((await reader.after(START, 10)).map((e) => e.runId)).toEqual(['run_a', 'run_b']);
    expect(fallbacks).not.toHaveBeenCalled();
  });

  it('REQ-587a: a message that is not a feed message is refused and reads go to Postgres', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    await owner.set(`${prefix}leader`, 'api-gone', { expiration: { type: 'PX', value: 60_000 } });
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', prefix, { onFallback: fallbacks });
    await vi.waitFor(async () => {
      // Again on each try: the subscription may not hold yet.
      await owner.publish(`${prefix}feed`, JSON.stringify({ kind: 'head', head: START }));
      fallbacks.mockClear();
      expect(await bus.after(START, 10)).toEqual([]);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    await owner.publish(`${prefix}feed`, '{"kind":"head","head":{"xactId":"x"}}');
    feed.append('run_a');
    await vi.waitFor(async () => {
      expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
    });
    expect(fallbacks).toHaveBeenCalled();
  });
});
