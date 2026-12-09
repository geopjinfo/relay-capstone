import { expect, it, vi } from 'vitest';
import type {
  Cache,
  EventBus,
  JobWake,
  ObjectStore,
  RateLimiter,
  RateVerdict,
  RunEvent,
} from '@relay/platform';

export function eventBusContract(
  factory: () => {
    bus: EventBus<RunEvent<string>>;
    publish: () => Promise<{ runIds: string[]; foreignRunId: string }>;
  },
): void {
  it('REQ-586: event pages preserve order and redeliver by stable id until the reader advances', async () => {
    const { bus, publish } = factory();
    const start = await bus.head();
    const { runIds, foreignRunId } = await publish();
    const allIds = [...runIds, foreignRunId];
    await vi.waitFor(
      async () => {
        expect((await bus.after(start, allIds.length)).map((event) => event.runId)).toEqual(allIds);
      },
      { timeout: 30_000 },
    );

    let cursor = start;
    for (const runId of runIds) {
      const page = await bus.after(cursor, 1);
      const event = page[0];
      expect(event?.runId).toBe(runId);
      if (event === undefined) throw new Error('expected an event');
      expect(event.position).not.toEqual(cursor);
      expect(Object.keys(event.position).sort()).toEqual(['eventId', 'xactId']);
      // A feed that knows the WAL timeline adds it (REQ-467, D-1934); others leave it out.
      if (event.timeline !== undefined) expect(event.timeline).toBeGreaterThanOrEqual(1);
      expect(
        Object.keys(event)
          .filter((k) => k !== 'timeline')
          .sort(),
      ).toEqual([
        'createdAt',
        'currentNodeId',
        'errorCode',
        'fromStatus',
        'position',
        'runId',
        'seq',
        'toStatus',
        'workflowId',
        'workspaceId',
      ]);
      expect(await bus.after(cursor, 1)).toEqual(page);
      expect(await bus.replay(cursor, 1)).toEqual(page);
      expect(await bus.exists(event.position)).toBe(true);
      cursor = event.position;
    }
    const [foreign] = await bus.after(cursor, 1);
    expect(foreign?.runId).toBe(foreignRunId);
    if (foreign === undefined) throw new Error('expected a foreign event in the process tail');
    expect(await bus.exists(foreign.position)).toBe(false);
    expect(await bus.replay(cursor, 1)).toEqual([]);
    expect(await bus.after(foreign.position, 1)).toEqual([]);
  }, 35_000);
}

export function jobWakeContract(
  factory: () => {
    listen: JobWake;
    publish: () => Promise<unknown>;
    observePayloads: () => Promise<{
      payloads: readonly (string | undefined)[];
      stop: () => Promise<void>;
    }>;
  },
): void {
  it('REQ-586a: the job wake adapter fans out commit hints and Postgres sends an empty payload', async () => {
    const { listen, publish, observePayloads } = factory();
    const raw = await observePayloads();
    const first = vi.fn();
    const second = vi.fn();
    const subscribe = (onNotify: () => void) =>
      listen({ onNotify, onUp: () => undefined, onDown: () => undefined });
    const sessions: ReturnType<JobWake>[] = [];
    try {
      sessions.push(subscribe(first));
      sessions.push(subscribe(second));
      await vi.waitFor(() => {
        expect(first.mock.calls).toEqual([[]]);
        expect(second.mock.calls).toEqual([[]]);
      });
      await publish();
      await vi.waitFor(() => {
        expect(first.mock.calls).toEqual([[], []]);
        expect(second.mock.calls).toEqual([[], []]);
        expect(raw.payloads).toEqual(['']);
      });
    } finally {
      await Promise.all([...sessions.map((session) => session.stop()), raw.stop()]);
    }
  });
}

export function cacheContract(
  factory: () => { cache: Cache<string>; advance: (ms: number) => void },
): void {
  it('REQ-586a: cache entries miss at expiry and a replacement gets its own TTL', () => {
    const { cache, advance } = factory();
    expect(cache.get('catalog')).toBeUndefined();
    cache.put('catalog', 'initial', 10);
    advance(9);
    expect(cache.get('catalog')).toBe('initial');
    cache.put('catalog', 'replacement', 10);
    advance(1);
    expect(cache.get('catalog')).toBe('replacement');
    advance(9);
    expect(cache.get('catalog')).toBeUndefined();
    cache.put('catalog', 'live');
    cache.put('catalog', 'disabled', 0);
    expect(cache.get('catalog')).toBeUndefined();
  });

  it('REQ-586a: invalidation is idempotent and leaves other cache keys intact', () => {
    const { cache, advance } = factory();
    cache.put('catalog', 'nodes');
    cache.put('route', 'GET');
    advance(60_000);
    expect(cache.get('catalog')).toBe('nodes');
    cache.invalidate('catalog');
    cache.invalidate('catalog');
    expect(cache.get('catalog')).toBeUndefined();
    expect(cache.get('route')).toBe('GET');
    cache.put('catalog', 'triggers');
    expect(cache.get('catalog')).toBe('triggers');
  });
}

export function objectStoreContract(factory: () => ObjectStore): void {
  it('REQ-586a: object put copies bytes, get returns independent bytes, and put overwrites', async () => {
    const store = factory();
    expect(await store.get('exports/a')).toBeUndefined();
    const source = Buffer.from([0, 255]);
    await store.put('exports/a', source);
    source[0] = 123;
    const read = await store.get('exports/a');
    expect(read).toEqual(Uint8Array.of(0, 255));
    if (read === undefined) throw new Error('expected an object');
    read[1] = 123;
    expect(await store.get('exports/a')).toEqual(Uint8Array.of(0, 255));
    await store.put('exports/a', new Uint8Array());
    expect(await store.get('exports/a')).toEqual(new Uint8Array());
  });

  it('REQ-586a: object list filters by prefix and delete is idempotent', async () => {
    const store = factory();
    expect(await store.list()).toEqual([]);
    for (const key of ['exports/b', 'payloads/a', 'exports/a']) {
      await store.put(key, Uint8Array.of(42));
    }
    expect(await store.list()).toEqual(['exports/a', 'exports/b', 'payloads/a']);
    expect(await store.list('exports/')).toEqual(['exports/a', 'exports/b']);
    expect(await store.list('missing/')).toEqual([]);
    await store.delete('exports/a');
    await store.delete('exports/a');
    expect(await store.get('exports/a')).toBeUndefined();
    expect(await store.list()).toEqual(['exports/b', 'payloads/a']);
  });
}

export function rateLimiterContract(
  factory: () => {
    limiter: RateLimiter;
    replica: RateLimiter;
    id: string;
    checkAtAge: (seconds: number) => Promise<RateVerdict>;
  },
): void {
  it('REQ-586: replicas share a fixed quota and a bucket resets at window expiry', async () => {
    const { limiter, replica, id, checkAtAge } = factory();
    const check = () => limiter.check('api_key', id);
    const verdicts = await Promise.all([check(), replica.check('api_key', id), check()]);
    expect(verdicts.filter((result) => result.allowed)).toHaveLength(2);
    expect(await replica.check('hook_ip', id)).toEqual({ allowed: true });

    expect(await checkAtAge(55)).toEqual({ allowed: false, retryAfterSeconds: 5 });
    expect(await checkAtAge(60)).toEqual({ allowed: true });
    expect(await replica.check('api_key', id)).toEqual({ allowed: true });
  });
}
