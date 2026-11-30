import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunEvent, RunEventPosition } from '@relay/db';
import {
  comparePositions,
  createEventStreams,
  eventIdOf,
  positionOf,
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
    after: (p: RunEventPosition, n: number) => after(p, n),
    replay: (p: RunEventPosition, n: number) => after(p, n, 'ws_default'),
    head: () => Promise.resolve(all.at(-1)?.position ?? { xactId: '0', eventId: '0' }),
  };
}

function sink() {
  const chunks: string[] = [];
  let ended = false;
  let accept = true;
  return {
    chunks,
    ended: () => ended,
    refuse: () => {
      accept = false;
    },
    sink: {
      write: (c: string) => {
        chunks.push(c);
        return accept;
      },
      end: () => {
        ended = true;
      },
    },
    ids: () =>
      chunks.flatMap((c) => {
        const m = /^id: (\S+)\n/.exec(c);
        return m?.[1] === undefined ? [] : [m[1]];
      }),
  };
}

let streams: EventStreams | undefined;
afterEach(async () => {
  await streams?.closeAll();
  vi.useRealTimers();
});

function build(f: ReturnType<typeof feed>, over: { maxStreams?: number; maxReplay?: number } = {}) {
  streams = createEventStreams({
    after: f.after,
    head: f.head,
    replay: f.replay,
    pollMs: 10,
    maxStreams: over.maxStreams ?? 10,
    maxReplay: over.maxReplay ?? 1_000,
    heartbeatMs: 60_000,
    recheckMs: 60_000,
    log: { warn: () => undefined },
  });
  return streams;
}

const request = (s: ReturnType<typeof sink>, over: Partial<StreamRequest> = {}): StreamRequest => ({
  workspaceId: 'ws_default',
  from: null,
  sink: s.sink,
  recheck: () => Promise.resolve(true),
  ...over,
});

describe('event stream service', () => {
  it('REQ-235: positions order by transaction id, then event id, numerically', () => {
    expect(comparePositions({ xactId: '9', eventId: '100' }, { xactId: '10', eventId: '1' })).toBe(
      -1,
    );
    expect(comparePositions({ xactId: '10', eventId: '2' }, { xactId: '10', eventId: '10' })).toBe(
      -1,
    );
    expect(eventIdOf({ xactId: '12', eventId: '34' })).toBe('12-34');
    expect(positionOf('12-34')).toEqual({ xactId: '12', eventId: '34' });
    for (const bad of ['', '12', '12-', 'a-1', '1-2-3', `${'9'.repeat(21)}-1`]) {
      expect(positionOf(bad), bad).toBeNull();
    }
  });

  it('REQ-235: a live stream gets only what follows, for its own workspace and filters', async () => {
    const f = feed([event(1, 1)]);
    const s = sink();
    const w = sink();
    build(f);
    await streams?.open(request(s));
    await streams?.open(request(w, { workflowId: 'wf_b' }));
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
    build(f);
    // The tail starts first, at the head.
    await streams?.open(request(live));
    f.all.push(event(6, 5));
    await vi.waitFor(() => {
      expect(live.ids()).toEqual(['6-5']);
    });
    const resumed = sink();
    await streams?.open(request(resumed, { from: { xactId: '1', eventId: '1' } }));
    f.all.push(event(7, 6));
    await vi.waitFor(() => {
      expect(resumed.ids()).toEqual(['2-2', '2-3', '6-5', '7-6']);
    });
  });

  it('REQ-235: a replay past its limit says reset and goes live', async () => {
    const f = feed(Array.from({ length: 1_200 }, (_, i) => event(i + 1, i + 1)));
    const s = sink();
    build(f, { maxReplay: 500 });
    await streams?.open(request(s, { from: { xactId: '0', eventId: '0' } }));
    expect(s.chunks.some((c) => c.startsWith('event: reset'))).toBe(true);
    expect(s.ids()).toHaveLength(500);
    f.all.push(event(2_000, 2_000));
    await vi.waitFor(() => {
      expect(s.ids().at(-1)).toBe('2000-2000');
    });
  });

  it('REQ-235: a client that stops reading is dropped, and the cap refuses one more', async () => {
    const f = feed();
    const slow = sink();
    build(f, { maxStreams: 1 });
    const end = await streams?.open(request(slow));
    expect(end).toBeTypeOf('function');
    expect(streams?.hasRoom()).toBe(false);
    expect(await streams?.open(request(sink()))).toBeNull();
    slow.refuse();
    f.all.push(event(1, 1));
    await vi.waitFor(() => {
      expect(slow.ended()).toBe(true);
    });
    expect(streams?.hasRoom()).toBe(true);
  });

  it('REQ-235: a failed principal check sends revoked and ends the stream; a check error does not', async () => {
    vi.useFakeTimers();
    const f = feed();
    streams = createEventStreams({
      after: f.after,
      head: f.head,
      replay: f.replay,
      pollMs: 1_000,
      maxStreams: 10,
      maxReplay: 10,
      heartbeatMs: 15_000,
      recheckMs: 60_000,
      log: { warn: () => undefined },
    });
    const s = sink();
    let answer: Promise<boolean> = Promise.reject(new Error('db down'));
    answer.catch(() => undefined);
    await streams.open(request(s, { recheck: () => answer }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.ended()).toBe(false);
    expect(s.chunks).toContain(': ping\n\n');
    answer = Promise.resolve(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.chunks.some((c) => c.startsWith('event: revoked'))).toBe(true);
    expect(s.ended()).toBe(true);
  });

  it('REQ-235: closeAll ends every stream and refuses new ones', async () => {
    const f = feed();
    const a = sink();
    build(f);
    await streams?.open(request(a));
    await streams?.closeAll();
    expect(a.ended()).toBe(true);
    expect(await streams?.open(request(sink()))).toBeNull();
  });
});
