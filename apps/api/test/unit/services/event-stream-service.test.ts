import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunEvent, RunEventPosition } from '@relay/db';
import {
  comparePositions,
  createEventStreams,
  eventIdOf,
  positionOf,
  type EventStreamOptions,
  type EventStreams,
  type StreamRequest,
} from '../../../src/services/event-stream-service.js';

// REQ-235 part two: the SSE stream's tail, replay and lifecycle, against an in-memory feed.

function event(x: number, id: number, over: Partial<RunEvent> = {}): RunEvent {
  return {
    position: { xactId: String(x), eventId: String(id) },
    workspaceId: 'ws_default',
    runId: `run_${String(id)}`,
    workflowId: 'wf_a',
    seq: 1,
    fromStatus: null,
    toStatus: 'queued',
    currentNodeId: null,
    errorCode: null,
    createdAt: new Date('2026-11-30T00:00:00Z'),
    ...over,
  };
}

/** The feed: every event, readable after a position in order, like the SQL functions. */
function feed(initial: RunEvent[] = []) {
  const all = [...initial];
  const calls = { head: 0, after: 0 };
  const after = (p: RunEventPosition, n: number, ws?: string) =>
    Promise.resolve(
      all
        .filter(
          (e) => comparePositions(e.position, p) > 0 && (ws === undefined || e.workspaceId === ws),
        )
        .slice(0, n),
    );
  return {
    all,
    calls,
    after: (p: RunEventPosition, n: number) => {
      calls.after += 1;
      return after(p, n);
    },
    replay: (p: RunEventPosition, n: number) => after(p, n, 'ws_default'),
    exists: (p: RunEventPosition) =>
      Promise.resolve(
        all.some((e) => e.workspaceId === 'ws_default' && comparePositions(e.position, p) === 0),
      ),
    head: () => {
      calls.head += 1;
      return Promise.resolve(all.at(-1)?.position ?? { xactId: '0', eventId: '0' });
    },
  };
}

function sink() {
  const chunks: string[] = [];
  let ended = false;
  let gone = false;
  let unsent = 0;
  return {
    chunks,
    ended: () => ended,
    leave: () => {
      gone = true;
    },
    backlog: (n: number) => {
      unsent = n;
    },
    sink: {
      write: (c: string) => {
        if (gone) return false;
        chunks.push(c);
        return true;
      },
      unsent: () => unsent,
      drained: () => Promise.resolve(),
      end: () => {
        ended = true;
      },
    },
    // A write can carry several frames: a poll's batch goes out in one write.
    ids: () => chunks.flatMap((c) => [...c.matchAll(/^id: (\S+)$/gm)].flatMap((m) => m[1] ?? [])),
  };
}

let streams: EventStreams | undefined;
afterEach(async () => {
  await streams?.closeAll();
  vi.useRealTimers();
});

function build(f: ReturnType<typeof feed>, over: Partial<EventStreamOptions> = {}): EventStreams {
  streams = createEventStreams({
    after: f.after,
    head: f.head,
    replay: f.replay,
    exists: f.exists,
    pollMs: 10,
    maxStreams: 10,
    maxPerCaller: 10,
    maxReplay: 1_000,
    maxUnsentBytes: 1_000_000,
    heartbeatMs: 60_000,
    recheckMs: 60_000,
    log: { warn: () => undefined },
    ...over,
  });
  return streams;
}

const request = (over: Partial<StreamRequest> = {}): StreamRequest => ({
  workspaceId: 'ws_default',
  principal: 'demo_token',
  from: null,
  recheck: () => Promise.resolve(true),
  ...over,
});

/** Starts a stream and runs it to live; returns the run promise. */
async function open(
  s: EventStreams,
  out: ReturnType<typeof sink>,
  over: Partial<StreamRequest> = {},
): Promise<void> {
  const started = await s.start(request(over));
  if (!started.ok) throw new Error(started.reason);
  await started.stream.run(out.sink);
}

describe('event stream service', () => {
  it('REQ-235: positions order numerically, and an id outside the columns is refused', () => {
    expect(comparePositions({ xactId: '9', eventId: '100' }, { xactId: '10', eventId: '1' })).toBe(
      -1,
    );
    expect(comparePositions({ xactId: '10', eventId: '2' }, { xactId: '10', eventId: '10' })).toBe(
      -1,
    );
    expect(eventIdOf({ xactId: '12', eventId: '34' })).toBe('12-34');
    expect(positionOf('12-34')).toEqual({ xactId: '12', eventId: '34' });
    expect(positionOf('18446744073709551615-9223372036854775807')).not.toBeNull();
    for (const bad of [
      '',
      '12',
      '12-',
      'a-1',
      '1-2-3',
      `${'9'.repeat(21)}-1`,
      '99999999999999999999-1',
      '1-9223372036854775808',
    ]) {
      expect(positionOf(bad), bad).toBeNull();
    }
  });

  it('REQ-235: a live stream gets only what follows, for its own workspace and filters', async () => {
    const f = feed([event(1, 1)]);
    const s = sink();
    const w = sink();
    const streams = build(f);
    await open(streams, s);
    await open(streams, w, { workflowId: 'wf_b' });
    f.all.push(
      event(2, 2),
      event(3, 3, { workspaceId: 'ws_other' }),
      event(4, 4, { workflowId: 'wf_b' }),
    );
    await vi.waitFor(() => {
      expect(s.ids()).toEqual(['2-2', '4-4']);
    });
    expect(w.ids()).toEqual(['4-4']);
    expect(s.chunks.join('')).toContain('"to_status":"queued"');
  });

  it('REQ-235: a resumed stream replays from its id, then joins the tail with no gap or repeat', async () => {
    const f = feed([
      event(1, 1),
      event(2, 2),
      event(2, 3),
      event(5, 4, { workspaceId: 'ws_other' }),
    ]);
    const live = sink();
    const streams = build(f);
    await open(streams, live);
    f.all.push(event(6, 5));
    await vi.waitFor(() => {
      expect(live.ids()).toEqual(['6-5']);
    });
    const resumed = sink();
    await open(streams, resumed, { from: { xactId: '1', eventId: '1' } });
    f.all.push(event(7, 6));
    await vi.waitFor(() => {
      expect(resumed.ids()).toEqual(['2-2', '2-3', '6-5', '7-6']);
    });
  });

  it('REQ-235: an id that is gone, foreign or from the future says reset and goes live', async () => {
    const f = feed([event(1, 1), event(2, 2, { workspaceId: 'ws_other' })]);
    const streams = build(f);
    for (const from of [
      { xactId: '0', eventId: '7' },
      { xactId: '2', eventId: '2' },
      { xactId: '999', eventId: '999' },
    ]) {
      const s = sink();
      await open(streams, s, { from });
      expect(s.chunks[0]).toContain('"reason":"unknown_last_event_id"');
      f.all.push(event(f.all.length + 10, f.all.length + 10));
      const want = eventIdOf(f.all.at(-1)?.position ?? { xactId: '0', eventId: '0' });
      await vi.waitFor(() => {
        expect(s.ids()).toContain(want);
      });
    }
  });

  it('REQ-235: a replay past its limit says reset, keeps its place, and goes live', async () => {
    const f = feed(Array.from({ length: 1_200 }, (_, i) => event(i + 1, i + 1)));
    const s = sink();
    const streams = build(f, { maxReplay: 500 });
    await open(streams, s, { from: { xactId: '1', eventId: '1' } });
    expect(s.chunks.some((c) => c.startsWith('event: reset'))).toBe(true);
    expect(s.ids()).toHaveLength(500);
    f.all.push(event(2_000, 2_000));
    await vi.waitFor(() => {
      expect(s.ids().at(-1)).toBe('2000-2000');
    });
    expect(new Set(s.ids()).size).toBe(s.ids().length);
  });

  it('REQ-235: a client that leaves during replay gets no timers, and its slot comes back', async () => {
    vi.useFakeTimers();
    const f = feed(Array.from({ length: 1_200 }, (_, i) => event(i + 1, i + 1)));
    const streams = build(f, { maxStreams: 1 });
    const s = sink();
    const started = await streams.start(request({ from: { xactId: '1', eventId: '1' } }));
    if (!started.ok) throw new Error(started.reason);
    const before = vi.getTimerCount();
    const running = started.stream.run({
      ...s.sink,
      drained: () => {
        started.stream.close();
        return Promise.resolve();
      },
    });
    await running;
    expect(s.ended()).toBe(true);
    // Only the tail's timer stopped with the last stream; no heartbeat or re-check was left.
    expect(vi.getTimerCount()).toBeLessThan(before);
    expect(vi.getTimerCount()).toBe(0);
    expect((await streams.start(request())).ok).toBe(true);
  });

  it('REQ-235: a live client too far behind is dropped; the caps refuse one more', async () => {
    const f = feed();
    const slow = sink();
    const streams = build(f, { maxStreams: 2, maxPerCaller: 1, maxUnsentBytes: 10 });
    await open(streams, slow, { principal: 'key:a' });
    expect(await streams.start(request({ principal: 'key:a' }))).toEqual({
      ok: false,
      reason: 'caller_full',
    });
    await open(streams, sink(), { principal: 'key:b' });
    expect(await streams.start(request({ principal: 'key:c' }))).toEqual({
      ok: false,
      reason: 'full',
    });
    slow.backlog(11);
    f.all.push(event(1, 1));
    await vi.waitFor(() => {
      expect(slow.ended()).toBe(true);
    });
    expect((await streams.start(request({ principal: 'key:c' }))).ok).toBe(true);
  });

  it('REQ-235: concurrent first opens start one tail, and a restart never runs two', async () => {
    vi.useFakeTimers();
    const f = feed([event(1, 1)]);
    const streams = build(f, { pollMs: 1_000 });
    const [a, b] = await Promise.all([streams.start(request()), streams.start(request())]);
    expect(f.calls.head).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    if (!a.ok || !b.ok) throw new Error('refused');
    a.stream.close();
    b.stream.close();
    expect(vi.getTimerCount()).toBe(0);
    const c = await streams.start(request());
    expect(c.ok).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.calls.after).toBe(5);
  });

  it('REQ-235: a failed principal check sends revoked and ends the stream; a check error does not', async () => {
    vi.useFakeTimers();
    const f = feed();
    const streams = build(f, { pollMs: 1_000, heartbeatMs: 15_000, recheckMs: 60_000 });
    const s = sink();
    let answer: Promise<boolean> = Promise.reject(new Error('db down'));
    answer.catch(() => undefined);
    await open(streams, s, { recheck: () => answer });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.ended()).toBe(false);
    expect(s.chunks).toContain(': ping\n\n');
    answer = Promise.resolve(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.chunks.some((c) => c.startsWith('event: revoked'))).toBe(true);
    expect(s.ended()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('REQ-235: a database error at start gives the slot back and throws', async () => {
    const f = feed();
    const streams = build(f, {
      maxStreams: 1,
      head: () => Promise.reject(new Error('db down')),
    });
    await expect(streams.start(request())).rejects.toThrow('db down');
    await expect(streams.start(request())).rejects.toThrow('db down');
  });

  it('REQ-235: closeAll ends every stream and refuses new ones', async () => {
    const f = feed();
    const a = sink();
    const streams = build(f);
    await open(streams, a);
    await streams.closeAll();
    expect(a.ended()).toBe(true);
    expect(await streams.start(request())).toEqual({ ok: false, reason: 'full' });
  });
  it('REQ-235: a run filter, a client gone at the reset and a failed tail poll', async () => {
    const f = feed([event(1, 1)]);
    const warned: string[] = [];
    let failNext = false;
    const streams = build(f, {
      after: (p, n) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error('db blip'));
        }
        return f.after(p, n);
      },
      log: { warn: (_o, msg) => warned.push(msg) },
    });
    const one = sink();
    await open(streams, one, { runId: 'run_3' });
    const gone = sink();
    gone.leave();
    await open(streams, gone, { from: { xactId: '0', eventId: '7' } });
    expect(gone.ended()).toBe(true);
    failNext = true;
    await vi.waitFor(() => {
      expect(warned).toContain('event stream tail failed');
    });
    f.all.push(event(2, 2), event(3, 3));
    await vi.waitFor(() => {
      expect(one.ids()).toEqual(['3-3']);
    });
  });

  it('REQ-235: a tail event is serialised once however many streams receive it', async () => {
    const f = feed([event(1, 1)]);
    const streams = build(f, { maxStreams: 50, maxPerCaller: 50 });
    const outs = Array.from({ length: 20 }, () => sink());
    for (const out of outs) await open(streams, out);
    // One stream that hasn't gone live yet: its buffered copy uses the same frame.
    const late = sink();
    const pending = await streams.start(request());
    if (!pending.ok) throw new Error(pending.reason);
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      f.all.push(event(2, 2), event(3, 3, { workspaceId: 'ws_other' }));
      await vi.waitFor(() => {
        for (const out of outs) expect(out.ids()).toEqual(['2-2']);
      });
      await pending.stream.run(late.sink);
      expect(late.ids()).toEqual(['2-2']);
      // One for the event the streams share; none for the other workspace's.
      expect(stringify).toHaveBeenCalledTimes(1);
    } finally {
      stringify.mockRestore();
    }
    expect(new Set(outs.map((o) => o.chunks.join(''))).size).toBe(1);
  });

  it('REQ-235: a poll batch reaches each stream in one write, filters and order kept', async () => {
    const f = feed([event(1, 1)]);
    const streams = build(f);
    const all = sink();
    const one = sink();
    await open(streams, all);
    await open(streams, one, { workflowId: 'wf_b' });
    f.all.push(
      event(2, 2),
      event(2, 3, { workflowId: 'wf_b' }),
      event(3, 4, { workspaceId: 'ws_other' }),
      event(4, 5),
    );
    await vi.waitFor(() => {
      expect(all.ids()).toEqual(['2-2', '2-3', '4-5']);
    });
    // The opening heartbeat is its own write; the batch is one more.
    const events = (chunks: readonly string[]) => chunks.filter((c) => c !== ': ping\n\n');
    expect(events(all.chunks)).toHaveLength(1);
    expect(one.ids()).toEqual(['2-3']);
    expect(events(one.chunks)).toHaveLength(1);
    // Each frame is still a whole SSE event.
    expect(
      events(all.chunks)[0]
        ?.split('\n\n')
        .filter((x) => x !== ''),
    ).toHaveLength(3);
  });

  it('REQ-253b: a stream opens with a heartbeat, before the first interval and after the replay', async () => {
    vi.useFakeTimers();
    const f = feed([event(1, 1), event(1, 2)]);
    const streams = build(f, { pollMs: 1_000, heartbeatMs: 15_000, recheckMs: 60_000 });
    const s = sink();
    await open(streams, s, { from: { xactId: '1', eventId: '1' } });
    expect(s.chunks.at(-1)).toBe(': ping\n\n');
    expect(s.ids()).toEqual(['1-2']);
  });
});
