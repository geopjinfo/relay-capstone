import { BroadcastChannel as NodeBroadcastChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../../src/api/api-fetch.js';
import { createTokenStore } from '../../../src/api/token-store.js';
import { createSseParser } from '../../../src/api/sse-parser.js';
import {
  followRunEvents,
  followSharedRunEvents,
  notifyRunEventSignOut,
} from '../../../src/api/run-events.js';
import { fakeFetch, memoryStorage } from '../../support/fake-api.js';

const run = {
  run_id: 'run_1',
  workflow_id: 'wf_expense_approval',
  seq: 2,
  from_status: 'queued',
  to_status: 'running',
  current_node_id: null,
  error_code: null,
  at: '2026-12-03T10:00:00Z',
};
const target = {
  run_id: run.run_id,
  workflow_id: run.workflow_id,
  from_status: run.from_status,
  to_status: run.to_status,
};
const session = 'a'.repeat(64);

function stream(text = '') {
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller;
    },
    cancel,
  });
  const send = (frame: string) => writer?.enqueue(new TextEncoder().encode(frame));
  if (text !== '') send(text);
  return {
    response: new Response(body, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }),
    send,
    end: () => writer?.close(),
    cancel,
  };
}

function setup(respond: () => Response | Promise<Response>) {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const fake = fakeFetch({ 'GET /events': respond });
  const tokens = createTokenStore(memoryStorage());
  tokens.set('must-not-be-sent');
  const client = createApiClient({ fetch: fake.fetch, tokens, newRequestId: () => 'test-request' });
  const cursor = { id: '' };
  const onRun = vi.fn();
  const onRefresh = vi.fn();
  const onStatus = vi.fn();
  const start = () => followRunEvents(client, cursor, { onRun, onRefresh, onStatus });
  return { ...fake, client, cursor, onRun, onRefresh, onStatus, start };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SSE parser', () => {
  it('REQ-253b: parses split chunks and CRLF, joins data lines and ignores heartbeats', () => {
    const frames = vi.fn();
    const parser = createSseParser(frames);
    for (const chunk of [
      '\uFEFF: ping\r',
      '\n\r\nid: 1-2\r\neve',
      'nt: run\r\ndata: one\r',
      '\ndata:  two\r\n\r',
      '\n: ping\n\n',
    ]) {
      parser.push(chunk);
    }
    expect(frames.mock.calls).toEqual([[{ id: '1-2', event: 'run', data: 'one\n two' }]]);
  });

  it('REQ-253b: carries ids across frames and handles clearing ids and ignoring NUL', () => {
    const frames = vi.fn();
    const parser = createSseParser(frames);
    parser.push(
      'id: 1-2\r\revent: run\rdata: a\r\rid: bad\0id\ndata: b\n\nid:\ndata:\n\ndata: partial\n',
    );
    expect(frames.mock.calls).toEqual([
      [{ id: '1-2', event: 'run', data: 'a' }],
      [{ id: '1-2', event: 'message', data: 'b' }],
      [{ id: '', event: 'message', data: '' }],
    ]);
  });
});

describe('run feed', () => {
  it('REQ-253b: reconnects with the last complete run id and delivers the next run event', async () => {
    const first = stream(
      `id: 1-2\nevent: run\ndata: ${JSON.stringify(run)}\n\nid: 1-3\nevent: run\ndata:`,
    );
    first.end();
    const next = { ...run, seq: 3, from_status: 'running', to_status: 'succeeded' };
    const second = stream(`id: 1-3\nevent: run\ndata: ${JSON.stringify(next)}\n\n`);
    const responses = [first.response, second.response];
    const feed = setup(() => responses.shift() ?? new Response(null, { status: 404 }));
    const stop = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(feed.calls.map((call) => call.headers.get('last-event-id'))).toEqual([null, '1-2']);
      expect(feed.calls[0]?.headers.get('authorization')).toBeNull();
      expect(feed.calls[0]?.headers.get('accept')).toBe('text/event-stream');
      expect(feed.onRun.mock.calls).toEqual([
        [run, '1-2'],
        [next, '1-3'],
      ]);
      expect(feed.cursor.id).toBe('1-3');
    } finally {
      stop();
    }
  });

  it.each([404, 401, 403])(
    'REQ-253b: HTTP %s falls back immediately and probes again later',
    async (status) => {
      const next = stream();
      const respond = vi
        .fn()
        .mockReturnValueOnce(new Response(null, { status }))
        .mockReturnValueOnce(next.response);
      const feed = setup(respond);
      const stop = feed.start();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
        expect(respond).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(respond).toHaveBeenCalledTimes(2);
        expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
        next.send(': pi');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
        next.send('ng\n\n');
        await vi.advanceTimersByTimeAsync(0);
        expect(feed.onStatus).toHaveBeenLastCalledWith('streaming');
      } finally {
        stop();
      }
    },
  );

  it('REQ-253b: a fallback probe can recover on a validated run event', async () => {
    const next = stream();
    const responses = [new Response(null, { status: 404 }), next.response];
    const feed = setup(() => responses.shift() ?? new Response(null, { status: 404 }));
    const stop = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
      next.send(`id: 1-2\nevent: run\ndata: ${JSON.stringify(run)}\n\n`);
      await vi.advanceTimersByTimeAsync(0);
      expect(feed.onStatus).toHaveBeenLastCalledWith('streaming');
      expect(feed.onRun).toHaveBeenCalledWith(run, '1-2');
    } finally {
      stop();
    }
  });

  it('REQ-253b: headers alone keep adaptive polling until the stream proves healthy', async () => {
    const feed = setup(() => stream().response);
    const stop = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(feed.onStatus).not.toHaveBeenCalledWith('streaming');
      await vi.advanceTimersByTimeAsync(44_999);
      expect(feed.onStatus).not.toHaveBeenCalledWith('streaming');
    } finally {
      stop();
    }
  });

  it('REQ-253b: three quick stream failures trigger polling, even with successful headers', async () => {
    const feed = setup(() => {
      const connection = stream('retry: 3000\n\n');
      connection.end();
      return connection.response;
    });
    const stop = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(8_999);
      expect(feed.calls).toHaveLength(2);
      expect(feed.onStatus).not.toHaveBeenCalledWith('polling');
      await vi.advanceTimersByTimeAsync(1);
      expect(feed.calls).toHaveLength(3);
      expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
    } finally {
      stop();
    }
  });

  it('REQ-253b: delayed partial and malformed frames count toward polling fallback', async () => {
    const connections = [stream(), stream(), stream()];
    const pending = [...connections];
    const feed = setup(() => pending.shift()?.response ?? new Response(null, { status: 404 }));
    const stop = feed.start();
    try {
      for (const [i, connection] of connections.entries()) {
        await vi.advanceTimersByTimeAsync(15_000);
        connection.send(i === 1 ? 'event: run\ndata: {}\n\n' : 'event: run\ndata:');
        connection.end();
        await vi.advanceTimersByTimeAsync(0);
        if (i < 2) await vi.advanceTimersByTimeAsync(3_000 * 2 ** i);
      }
      expect(feed.calls).toHaveLength(3);
      expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
    } finally {
      stop();
    }
  });

  it('REQ-253b: unrecognized stream traffic expires and falls back to polling', async () => {
    const connections = [stream(), stream(), stream()];
    const pending = [...connections];
    const feed = setup(() => pending.shift()?.response ?? new Response(null, { status: 404 }));
    const stop = feed.start();
    try {
      for (const [index, connection] of connections.entries()) {
        await vi.advanceTimersByTimeAsync(15_000);
        connection.send(': proxy keepalive\n\n');
        await vi.advanceTimersByTimeAsync(15_000);
        connection.send('event: unknown\ndata: {}\n\nevent: run\ndata:');
        await vi.advanceTimersByTimeAsync(14_999);
        connection.send(JSON.stringify(run));
        await vi.advanceTimersByTimeAsync(0);
        expect(connection.cancel).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(connection.cancel).toHaveBeenCalledOnce();
        if (index < 2) await vi.advanceTimersByTimeAsync(3_000 * 2 ** index);
      }
      expect(feed.calls).toHaveLength(3);
      expect(feed.onRun).not.toHaveBeenCalled();
      expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
    } finally {
      stop();
    }
  });

  it.each([
    { name: 'a heartbeat', frame: ': ping\n\n' },
    {
      name: 'a duplicate run event',
      frame: `id: 1-2\nevent: run\ndata: ${JSON.stringify(run)}\n\n`,
    },
    { name: 'a reset event', frame: 'event: reset\ndata: {"reason":"replay_limit"}\n\n' },
  ])('REQ-253b: $name resets the watchdog and consecutive failures', async ({ frame }) => {
    const first = stream();
    first.end();
    const next = stream();
    const final = stream();
    const responses = [first.response, next.response, final.response];
    const feed = setup(() => responses.shift() ?? new Response(null, { status: 404 }));
    feed.cursor.id = '1-2';
    const stop = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(33_000);
      next.send(frame);
      await vi.advanceTimersByTimeAsync(44_999);
      expect(next.cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(next.cancel).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(feed.calls).toHaveLength(3);
      expect(feed.onStatus).toHaveBeenCalledWith('streaming');
      expect(feed.onStatus).toHaveBeenLastCalledWith('connecting');
    } finally {
      stop();
    }
  });

  it('REQ-253b: reset refreshes run queries and clears a stale resume id', async () => {
    const first = stream('event: reset\ndata: {"reason":"unknown_last_event_id"}\n\n');
    first.end();
    const second = stream();
    const responses = [first.response, second.response];
    const feed = setup(() => responses.shift() ?? second.response);
    feed.cursor.id = '1-2';
    const stop = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(feed.onRefresh).toHaveBeenCalledTimes(1);
      expect(feed.cursor.id).toBe('');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(feed.calls.map((call) => call.headers.get('last-event-id'))).toEqual(['1-2', null]);
    } finally {
      stop();
    }
  });

  it('REQ-253b: pausing cancels the reader and resuming reuses its last id', async () => {
    const first = stream(`id: 1-2\nevent: run\ndata: ${JSON.stringify(run)}\n\n`);
    const second = stream();
    const responses = [first.response, second.response];
    const feed = setup(() => responses.shift() ?? second.response);
    const stop = feed.start();
    await vi.advanceTimersByTimeAsync(0);
    stop();
    expect(feed.calls[0]?.signal?.aborted).toBe(true);
    expect(first.cancel).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(feed.calls).toHaveLength(1);
    const stopResumed = feed.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(feed.calls[1]?.headers.get('last-event-id')).toBe('1-2');
    } finally {
      stopResumed();
    }
  });
});

describe('run feed ownership', () => {
  it('REQ-253b: only same-session followers receive minimal run metadata and resume on takeover', async () => {
    // Serialize the two lock callbacks like the browser's exclusive lock queue.
    let lock = Promise.resolve();
    const request = vi.fn((_name: string, options: LockOptions, hold: () => Promise<void>) => {
      lock = lock.then(async () => {
        options.signal?.throwIfAborted();
        await hold();
      });
      return lock;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    vi.stubGlobal('BroadcastChannel', NodeBroadcastChannel);
    const close = vi.spyOn(NodeBroadcastChannel.prototype, 'close');
    const first = stream();
    const second = stream();
    const leader = setup(() => first.response);
    const follower = setup(() => second.response);
    const other = setup(() => stream().response);
    const onSessionEnded = vi.fn();
    // Use real timers for delivery over the native BroadcastChannel.
    vi.useRealTimers();
    const stopLeader = followSharedRunEvents(leader.client, leader.cursor, {
      ...leader,
      session,
    });
    const stopFollower = followSharedRunEvents(follower.client, follower.cursor, {
      ...follower,
      session,
      onSessionEnded,
    });
    const stopOther = followSharedRunEvents(other.client, other.cursor, {
      ...other,
      session: 'b'.repeat(64),
    });
    const unscoped = new NodeBroadcastChannel('relay-run-events');
    const onUnscoped = vi.fn();
    unscoped.onmessage = onUnscoped;
    try {
      expect(follower.onStatus).toHaveBeenLastCalledWith('polling');
      first.send(': ping\n\n');
      await vi.waitFor(() => {
        expect(follower.onStatus).toHaveBeenLastCalledWith('streaming');
      });
      expect(request.mock.calls.map(([name]) => name)).toEqual([
        'relay-run-events',
        'relay-run-events',
        'relay-run-events',
      ]);
      expect(leader.calls).toHaveLength(1);
      expect(follower.calls).toHaveLength(0);
      first.send(`id: 1-2\nevent: run\ndata: ${JSON.stringify(run)}\n\n`);
      await vi.waitFor(() => {
        expect(follower.onRun).toHaveBeenCalledWith(target, '1-2');
      });
      expect(leader.calls[0]?.headers.get('x-relay-event-session')).toBe(session);
      expect(other.onRun).not.toHaveBeenCalled();
      expect(other.onStatus).toHaveBeenLastCalledWith('polling');
      expect(onUnscoped).not.toHaveBeenCalled();
      stopLeader();
      await vi.waitFor(() => {
        expect(follower.calls).toHaveLength(1);
      });
      expect(leader.calls[0]?.signal?.aborted).toBe(true);
      expect(follower.calls[0]?.headers.get('last-event-id')).toBe('1-2');
      const closedBeforeSignOut = close.mock.calls.length;
      notifyRunEventSignOut(session);
      await vi.waitFor(() => {
        expect(onSessionEnded).toHaveBeenCalledOnce();
      });
      expect(follower.calls[0]?.signal?.aborted).toBe(true);
      expect(close).toHaveBeenCalledTimes(closedBeforeSignOut + 2);
    } finally {
      stopLeader();
      stopFollower();
      stopOther();
      unscoped.close();
    }
  });

  it('REQ-731: tabs share a stream only within one workspace, and sign-out still reaches all', async () => {
    const held = new Map<string, Promise<void>>();
    const request = vi.fn((name: string, options: LockOptions, hold: () => Promise<void>) => {
      // One queue per lock name, like the browser.
      const next = (held.get(name) ?? Promise.resolve()).then(async () => {
        options.signal?.throwIfAborted();
        await hold();
      });
      held.set(name, next);
      return next;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    vi.stubGlobal('BroadcastChannel', NodeBroadcastChannel);
    const one = stream();
    const two = stream();
    const first = setup(() => one.response);
    const second = setup(() => two.response);
    const firstEnded = vi.fn();
    const secondEnded = vi.fn();
    vi.useRealTimers();
    const stopFirst = followSharedRunEvents(first.client, first.cursor, {
      ...first,
      session,
      workspace: 'ws_one',
      onSessionEnded: firstEnded,
    });
    const stopSecond = followSharedRunEvents(second.client, second.cursor, {
      ...second,
      session,
      workspace: 'ws_two',
      onSessionEnded: secondEnded,
    });
    try {
      await vi.waitFor(() => {
        expect(first.calls).toHaveLength(1);
        expect(second.calls).toHaveLength(1);
      });
      expect(request.mock.calls.map(([name]) => name)).toEqual([
        'relay-run-events:ws:ws_one',
        'relay-run-events:ws:ws_two',
      ]);
      one.send(`id: 1-2\nevent: run\ndata: ${JSON.stringify(run)}\n\n`);
      await vi.waitFor(() => {
        expect(first.onRun).toHaveBeenCalledWith(target, '1-2');
      });
      expect(second.onRun).not.toHaveBeenCalled();
      notifyRunEventSignOut(session);
      await vi.waitFor(() => {
        expect(firstEnded).toHaveBeenCalledOnce();
        expect(secondEnded).toHaveBeenCalledOnce();
      });
      expect(first.calls[0]?.signal?.aborted).toBe(true);
      expect(second.calls[0]?.signal?.aborted).toBe(true);
    } finally {
      stopFirst();
      stopSecond();
    }
  });

  it('REQ-253b: without Web Locks a tab polls without opening a stream', () => {
    vi.stubGlobal('navigator', {});
    const feed = setup(() => stream().response);
    const stop = followSharedRunEvents(feed.client, feed.cursor, { ...feed, session });
    try {
      expect(feed.onStatus).toHaveBeenLastCalledWith('polling');
      expect(feed.calls).toHaveLength(0);
    } finally {
      stop();
    }
  });
});
