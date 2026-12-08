import type { EventBus, EventReference, RunEventPosition } from '@relay/platform';
import { createServer } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startValkey, type Valkey } from '../../../../test/harness/valkey.js';
import { closeRedis, openRedis, type RedisConnection } from '../../src/connection.js';
import { createRedisEventBus, type EventCodec, type RedisEventBus } from '../../src/event-bus.js';

const START: RunEventPosition = { xactId: '0', eventId: '0' };
const quiet = { warn: () => undefined, info: () => undefined };

/** An in-memory feed standing in for Postgres, counting the reads that reach it. */
function memoryFeed() {
  const log: EventReference[] = [];
  // Called after the slice is taken, so a hook set before an append sees every read of it.
  const hooks: { onRead?: (position: RunEventPosition, found: number) => Promise<void> } = {};
  /** Every read that found events, timed when its slice was taken. */
  const reads: { at: number; from: string }[] = [];
  const after = vi.fn(async (position: RunEventPosition, limit: number) => {
    const i =
      position.eventId === '0'
        ? 0
        : log.findIndex((e) => e.position.eventId === position.eventId) + 1;
    const page = log.slice(i, i + limit);
    if (page.length > 0) reads.push({ at: Date.now(), from: position.eventId });
    await hooks.onRead?.(position, page.length);
    return page;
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
    hooks,
    reads,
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

/**
 * The leader picks its starting point at the head on its first tick, after taking the lease; a
 * backlog appended before that would be skipped, so wait for its first read.
 */
async function leaderHasRead(feed: ReturnType<typeof memoryFeed>): Promise<void> {
  await vi.waitFor(
    () => {
      expect(feed.after).toHaveBeenCalled();
    },
    { timeout: 10_000 },
  );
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

let valkey: Valkey;
const clients: RedisConnection[] = [];
const buses: RedisEventBus<EventReference>[] = [];
let prefixN = 0;

async function connect(name = 'relay-test-feed', url = valkey.url): Promise<RedisConnection> {
  const client = openRedis({ url, name, onError: () => undefined });
  clients.push(client);
  if (url === valkey.url) {
    await vi.waitFor(() => {
      expect(client.isReady).toBe(true);
    });
  }
  return client;
}

async function busFor(
  feed: ReturnType<typeof memoryFeed>,
  instanceId: string,
  keyPrefix: string,
  extra: {
    staleMs?: number;
    bufferSize?: number;
    onFallback?: () => void;
    publisher?: RedisConnection;
    subscriber?: RedisConnection;
    pollMs?: number;
    log?: { warn(obj: object, msg: string): void; info(obj: object, msg: string): void };
  } = {},
): Promise<RedisEventBus<EventReference>> {
  const bus = createRedisEventBus({
    source: feed.source,
    publisher: extra.publisher ?? (await connect()),
    subscriber: extra.subscriber ?? (await connect()),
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

  it('REQ-587a: when the lease holder goes quiet, a reader with a full buffer goes stale and reads Postgres', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const fallbacks = vi.fn();
    const leader = await busFor(feed, 'api-1', prefix);
    const reader = await busFor(feed, 'api-2', prefix, { staleMs: 300, onFallback: fallbacks });
    feed.append('run_a');
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await reader.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    await leader.stop();
    await reader.stop();
    const owner = await connect();
    await owner.set(`${prefix}leader`, 'api-gone', { expiration: { type: 'PX', value: 60_000 } });
    await new Promise((r) => setTimeout(r, 400));
    fallbacks.mockClear();
    feed.append('run_b');
    expect((await reader.after(START, 10)).map((e) => e.runId)).toEqual(['run_a', 'run_b']);
    expect(fallbacks).toHaveBeenCalledTimes(1);
  });

  it('REQ-587a: a stopping lease holder hands the lease back', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    const bus = await busFor(feed, 'api-1', prefix);
    await vi.waitFor(async () => {
      expect(await owner.get(`${prefix}leader`)).toBe('api-1');
    });
    await bus.stop();
    expect(await owner.get(`${prefix}leader`)).toBeNull();
  });

  it('REQ-587a: after a Postgres read, the buffer is used only once it has caught up, so a reader never steps back', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    await owner.set(`${prefix}leader`, 'api-gone', { expiration: { type: 'PX', value: 60_000 } });
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', prefix, { onFallback: fallbacks });
    await vi.waitFor(async () => {
      await owner.publish(`${prefix}feed`, JSON.stringify({ kind: 'head', head: START }));
      fallbacks.mockClear();
      expect(await bus.after(START, 10)).toEqual([]);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    const a = feed.append('run_a');
    feed.append('run_b');
    // A cursor the buffer doesn't hold reads Postgres, which is ahead of the buffer.
    expect((await bus.after(a.position, 10)).map((e) => e.runId)).toEqual(['run_b']);
    fallbacks.mockClear();
    // The buffer still ends at the start; it must not answer with the older, empty view.
    expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a', 'run_b']);
    expect(fallbacks).toHaveBeenCalledTimes(1);
  });

  it('REQ-587a: the buffer keeps its newest events, and older cursors read Postgres', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', prefix, { bufferSize: 2, onFallback: fallbacks });
    await live(bus, fallbacks);
    const [a, b] = ['run_a', 'run_b', 'run_c'].map((id) => feed.append(id));
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await bus.after(b?.position ?? START, 10)).map((e) => e.runId)).toEqual(['run_c']);
      expect((await bus.after(a?.position ?? START, 10)).map((e) => e.runId)).toEqual([
        'run_b',
        'run_c',
      ]);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a', 'run_b', 'run_c']);
    expect(fallbacks).toHaveBeenCalledTimes(1);
  });

  it('REQ-587a: a tail position that does not match, or an event that does not move forward, sends reads to Postgres', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    await owner.set(`${prefix}leader`, 'api-gone', { expiration: { type: 'PX', value: 60_000 } });
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', prefix, { onFallback: fallbacks });
    await vi.waitFor(async () => {
      await owner.publish(`${prefix}feed`, JSON.stringify({ kind: 'head', head: START }));
      fallbacks.mockClear();
      expect(await bus.after(START, 10)).toEqual([]);
      expect(fallbacks).not.toHaveBeenCalled();
    });
    feed.append('run_a');
    await owner.publish(
      `${prefix}feed`,
      JSON.stringify({ kind: 'head', head: { xactId: '5', eventId: '5' } }),
    );
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
      expect(fallbacks).toHaveBeenCalledTimes(1);
    });
    await owner.publish(`${prefix}feed`, JSON.stringify({ kind: 'head', head: START }));
    await owner.publish(
      `${prefix}feed`,
      JSON.stringify({
        kind: 'event',
        prev: { xactId: '9', eventId: '9' },
        event: { position: { xactId: '3', eventId: '3' }, runId: 'run_backwards' },
      }),
    );
    await vi.waitFor(async () => {
      fallbacks.mockClear();
      expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
      expect(fallbacks).toHaveBeenCalledTimes(1);
    });
  });

  it('REQ-587a: a bus started while Redis is down reads Postgres, then uses Redis once it starts', async () => {
    const port = await freePort();
    const url = `redis://127.0.0.1:${String(port)}`;
    const feed = memoryFeed();
    const fallbacks = vi.fn();
    const bus = await busFor(feed, 'api-1', `t${String((prefixN += 1))}:`, {
      onFallback: fallbacks,
      publisher: await connect('relay-test-late', url),
      subscriber: await connect('relay-test-late-feed', url),
    });
    feed.append('run_a');
    expect((await bus.after(START, 10)).map((e) => e.runId)).toEqual(['run_a']);
    expect(fallbacks).toHaveBeenCalledTimes(1);
    const late = await startValkey(port);
    try {
      const b = feed.append('run_b');
      await vi.waitFor(
        async () => {
          fallbacks.mockClear();
          expect(await bus.after(b.position, 10)).toEqual([]);
          expect(fallbacks).not.toHaveBeenCalled();
        },
        { timeout: 15_000, interval: 100 },
      );
    } finally {
      await bus.stop();
      await late.stop();
    }
  }, 120_000);

  it('REQ-587a: after a dropped subscription nothing is missed, and the buffer serves again once it is back', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const fallbacks = vi.fn();
    const subscriber = await connect('relay-test-dropped');
    const bus = await busFor(feed, 'api-1', prefix, { onFallback: fallbacks, subscriber });
    await live(bus, fallbacks);
    const killer = await connect();
    await killer.sendCommand(['CLIENT', 'KILL', 'TYPE', 'pubsub']);
    const a = feed.append('run_a');
    await vi.waitFor(
      async () => {
        // From the newest event, which a buffer that is back holds once the next tick lands.
        const tick = feed.append('run_tick');
        await new Promise((r) => setTimeout(r, 150));
        fallbacks.mockClear();
        expect(await bus.after(tick.position, 100)).toEqual([]);
        expect(fallbacks).not.toHaveBeenCalled();
      },
      { timeout: 15_000, interval: 200 },
    );
    const truth = (await feed.source.after(START, 1_000)).map((e) => e.runId);
    expect(truth[0]).toBe('run_a');
    expect((await bus.after(START, 1_000)).map((e) => e.runId)).toEqual(truth);
    expect(await bus.after(a.position, 1_000)).toHaveLength(truth.length - 1);
  }, 30_000);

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

  it('REQ-587a: a lease holder publishes at most four pages a tick and saves the cursor after each', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    // The next tick starts pollMs (2 s) after the last one ends, so only a gap that long splits ticks.
    await busFor(feed, 'api-1', prefix, { pollMs: 2_000 });
    await vi.waitFor(
      async () => {
        expect(await owner.get(`${prefix}leader`)).toBe('api-1');
      },
      { timeout: 10_000 },
    );
    await leaderHasRead(feed);
    for (let i = 0; i < 2_300; i += 1) feed.append(`run_${String(i)}`);
    await vi.waitFor(
      async () => {
        expect(await owner.get(`${prefix}cursor`)).toBe(
          JSON.stringify({ xactId: '2300', eventId: '2300' }),
        );
      },
      { timeout: 20_000 },
    );
    const ticks: string[][] = [];
    for (const [i, r] of feed.reads.entries()) {
      const prev = feed.reads[i - 1];
      if (prev === undefined || r.at - prev.at > 1_900) ticks.push([r.from]);
      else ticks.at(-1)?.push(r.from);
    }
    expect(ticks).toEqual([['0', '500', '1000', '1500'], ['2000']]);
  }, 30_000);

  it('REQ-587a: a lease lost mid-backlog stops the drain with a warning, and the drain resumes from the saved cursor', async () => {
    const feed = memoryFeed();
    const prefix = `t${String((prefixN += 1))}:`;
    const owner = await connect();
    const warned: { obj: object; msg: string }[] = [];
    await busFor(feed, 'api-1', prefix, {
      pollMs: 100,
      log: { warn: (obj, msg) => warned.push({ obj, msg }), info: () => undefined },
    });
    await vi.waitFor(async () => {
      expect(await owner.get(`${prefix}leader`)).toBe('api-1');
    });
    await leaderHasRead(feed);
    let stolen = false;
    feed.hooks.onRead = async (position, found) => {
      // Another replica takes the lease while the first page of the backlog is being read, and
      // holds it until the test hands it back.
      if (!stolen && position.eventId === '0' && found > 0) {
        stolen = true;
        await owner.set(`${prefix}leader`, 'api-2', { expiration: { type: 'PX', value: 30_000 } });
      }
    };
    for (let i = 0; i < 1_200; i += 1) feed.append(`run_${String(i)}`);
    await vi.waitFor(
      () => {
        expect(warned.map((w) => w.msg)).toContain('event feed lease lost mid-backlog; following');
      },
      { timeout: 10_000 },
    );
    expect(warned.find((w) => w.msg.includes('mid-backlog'))?.obj).toEqual({
      instance_id: 'api-1',
      pages_published: 1,
    });
    expect(await owner.get(`${prefix}cursor`)).toBe(
      JSON.stringify({ xactId: '500', eventId: '500' }),
    );
    // api-2 goes away; api-1 takes the lease back and goes on from 500, not from the head.
    await owner.del(`${prefix}leader`);
    await vi.waitFor(
      async () => {
        expect(await owner.get(`${prefix}cursor`)).toBe(
          JSON.stringify({ xactId: '1200', eventId: '1200' }),
        );
      },
      { timeout: 10_000 },
    );
    expect(feed.after.mock.calls.map(([p]) => p.eventId)).toContain('500');
  }, 30_000);
});
