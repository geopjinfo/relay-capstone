import { expect, it, vi } from 'vitest';
import type { EventBus, JobWake, RateLimiter, RateVerdict, RunEvent } from '@relay/platform';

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
      expect(Object.keys(event).sort()).toEqual([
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
  },
): void {
  it('REQ-586: the job wake adapter fans out commit hints without a payload', async () => {
    const { listen, publish } = factory();
    const first = vi.fn();
    const second = vi.fn();
    const subscribe = (onNotify: () => void) =>
      listen({ onNotify, onUp: () => undefined, onDown: () => undefined });
    const sessions = [subscribe(first), subscribe(second)];
    try {
      await vi.waitFor(() => {
        expect(first.mock.calls).toEqual([[]]);
        expect(second.mock.calls).toEqual([[]]);
      });
      await publish();
      await vi.waitFor(() => {
        expect(first.mock.calls).toEqual([[], []]);
        expect(second.mock.calls).toEqual([[], []]);
      });
    } finally {
      await Promise.all(sessions.map((session) => session.stop()));
    }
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
