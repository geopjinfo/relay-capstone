import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerError, type DockerPort, type Target } from '../../src/docker.js';
import { CHAOS_LABEL, createGate, type GateOptions, type KillClock } from '../../src/gate.js';
import { fileKillClock } from '../../src/kill-clock.js';

const TOKEN = 'g'.repeat(40);
const WORKER = { id: `abc123def456${'0'.repeat(52)}`, name: 'relay-worker-1' };
const OTHER = { id: `abc123def999${'1'.repeat(52)}`, name: 'relay-worker-2' };

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A gate on a free port over a fake Docker, with a clock the test moves. */
async function gate(
  targets: Target[],
  over: Partial<DockerPort> = {},
  restartAfterMs = 0,
  extra: Partial<Pick<GateOptions, 'project' | 'killClock'>> = {},
) {
  const calls: { listed: (string | readonly string[])[]; killed: string[]; started: string[] } = {
    listed: [],
    killed: [],
    started: [],
  };
  const timers: { fn: () => void; ms: number }[] = [];
  const clock = { t: 1_000_000 };
  const docker: DockerPort = {
    listLabelled: (label) => {
      calls.listed.push(label);
      return Promise.resolve(targets);
    },
    kill: (id) => {
      calls.killed.push(id);
      return Promise.resolve();
    },
    start: (id) => {
      calls.started.push(id);
      return Promise.resolve();
    },
    ...over,
  };
  const handle = createGate({
    docker,
    token: TOKEN,
    project: 'relay',
    minGapMs: 30_000,
    restartAfterMs,
    later: (fn, ms) => timers.push({ fn, ms }),
    now: () => clock.t,
    log: pino({ level: 'silent' }),
    ...extra,
  });
  const server = createServer((req, res) => void handle(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const base = `http://127.0.0.1:${String(port)}`;
  const call = (method: string, path: string, token = TOKEN) =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { call, calls, clock, timers };
}

describe('REQ-491: chaos gate', () => {
  it('REQ-491: kills only a container carrying relay.chaos=allowed, with SIGKILL', async () => {
    const g = await gate([WORKER]);
    const res = await g.call('POST', '/kill/abc123def456');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ killed: 'relay-worker-1' });
    expect(g.calls.listed).toEqual([[CHAOS_LABEL, 'com.docker.compose.project=relay']]);
    expect(g.calls.killed).toEqual([WORKER.id]);
  });

  it('REQ-491: refuses a container that is not in the labelled list, such as Postgres', async () => {
    const g = await gate([WORKER]);
    const res = await g.call('POST', '/kill/fedcba987654');
    expect(res.status).toBe(404);
    expect(g.calls.killed).toEqual([]);
  });

  it('REQ-491: refuses a prefix that matches two labelled containers', async () => {
    const g = await gate([WORKER, OTHER]);
    expect((await g.call('POST', '/kill/abc123def')).status).toBe(400);
    expect((await g.call('POST', '/kill/abc123def4')).status).toBe(400);
    const both = await gate([
      WORKER,
      { ...OTHER, id: `${WORKER.id.slice(0, 20)}${'2'.repeat(44)}` },
    ]);
    expect((await both.call('POST', '/kill/abc123def456')).status).toBe(404);
    expect(both.calls.killed).toEqual([]);
  });

  it('REQ-491: allows one kill per 30 s across every caller, with Retry-After', async () => {
    const g = await gate([WORKER, OTHER]);
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(200);
    g.clock.t += 10_000;
    const refused = await g.call('POST', '/kill/abc123def999');
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('20');
    g.clock.t += 20_000;
    expect((await g.call('POST', '/kill/abc123def999')).status).toBe(200);
    expect(g.calls.killed).toHaveLength(2);
  });

  it('REQ-491: two kills in the same instant cannot both pass', async () => {
    // Docker answers only once both calls are in flight, so the second can't wait for the first.
    let release: () => void = () => undefined;
    const bothIn = new Promise<void>((r) => (release = r));
    let calls = 0;
    const g = await gate([WORKER, OTHER], {
      listLabelled: async () => {
        calls += 1;
        if (calls === 2) release();
        await Promise.race([bothIn, new Promise((r) => setTimeout(r, 500))]);
        return [WORKER, OTHER];
      },
    });
    const [a, b] = await Promise.all([
      g.call('POST', '/kill/abc123def456'),
      g.call('POST', '/kill/abc123def999'),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 429]);
    expect(calls).toBe(1);
  });

  it('REQ-491: a kill refused before Docker acts, or of a container already gone, keeps the 30 s free', async () => {
    let gone = true;
    const g = await gate([WORKER], {
      kill: () => {
        if (!gone) return Promise.resolve();
        gone = false;
        return Promise.reject(new DockerError('docker kill answered 404', 404));
      },
    });
    expect((await g.call('POST', '/kill/fedcba987654')).status).toBe(404);
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(404);
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(200);
  });

  it('REQ-491: a kill that failed after Docker may have acted still uses up the 30 s', async () => {
    const g = await gate([WORKER], {
      kill: () => Promise.reject(new DockerError('docker kill timed out', 504)),
    });
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(504);
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(429);
  });

  it('REQ-490: starts the container it killed again after the restart delay', async () => {
    const g = await gate([WORKER], {}, 10_000);
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(200);
    expect(g.timers.map((t) => t.ms)).toEqual([10_000]);
    expect(g.calls.started).toEqual([]);
    for (const t of g.timers) t.fn();
    expect(g.calls.started).toEqual([WORKER.id]);
  });

  it('REQ-490: restarts nothing when the delay is 0 or the container was already gone', async () => {
    const off = await gate([WORKER]);
    expect((await off.call('POST', '/kill/abc123def456')).status).toBe(200);
    expect(off.timers).toEqual([]);
    const gone = await gate(
      [WORKER],
      { kill: () => Promise.reject(new DockerError('docker kill answered 404', 404)) },
      10_000,
    );
    expect((await gone.call('POST', '/kill/abc123def456')).status).toBe(404);
    expect(gone.timers).toEqual([]);
  });

  it('REQ-490: a kill that failed after Docker may have acted still gets its restart', async () => {
    const g = await gate(
      [WORKER],
      { kill: () => Promise.reject(new DockerError('docker kill timed out', 504)) },
      10_000,
    );
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(504);
    for (const t of g.timers) t.fn();
    expect(g.calls.started).toEqual([WORKER.id]);
  });

  it('REQ-490: a failed restart is logged, not thrown', async () => {
    const g = await gate(
      [WORKER],
      { start: () => Promise.reject(new DockerError('docker start answered 500', 502)) },
      10_000,
    );
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(200);
    for (const t of g.timers) t.fn();
    await new Promise((r) => setImmediate(r));
    expect((await g.call('GET', '/health')).status).toBe(200);
  });

  it('REQ-491: answers nothing but health, the labelled list and kill', async () => {
    const g = await gate([WORKER]);
    expect((await g.call('GET', '/targets')).status).toBe(200);
    for (const [method, path] of [
      ['POST', '/containers/abc123def456/stop'],
      ['GET', '/containers/json'],
      ['POST', '/containers/create'],
      ['DELETE', '/kill/abc123def456'],
      ['GET', '/kill/abc123def456'],
      ['POST', '/kill/abc123def456/exec'],
    ] as const)
      expect((await g.call(method, path)).status, `${method} ${path}`).toBe(404);
    expect(g.calls.killed).toEqual([]);
  });

  it('REQ-491: needs the gate token for everything but health', async () => {
    const g = await gate([WORKER]);
    expect((await g.call('POST', '/kill/abc123def456', 'x'.repeat(40))).status).toBe(401);
    expect((await g.call('GET', '/targets', '')).status).toBe(401);
    expect((await g.call('GET', '/health', '')).status).toBe(200);
    expect(g.calls.killed).toEqual([]);
  });

  it('REQ-491: refuses a target that is not hex before asking Docker', async () => {
    const g = await gate([WORKER]);
    for (const target of ['..%2Fcontainers', 'ABC123DEF456', 'abc', 'postgres'])
      expect((await g.call('POST', `/kill/${target}`)).status, target).toBe(400);
    expect(g.calls.listed).toEqual([]);
  });

  it("REQ-491: with a project named, lists and kills only that compose project's labelled containers", async () => {
    const g = await gate([WORKER], {}, 0, { project: 'relay-demo' });
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(200);
    expect((await g.call('GET', '/targets')).status).toBe(200);
    const asked = [CHAOS_LABEL, 'com.docker.compose.project=relay-demo'];
    expect(g.calls.listed).toEqual([asked, asked]);
  });

  it('REQ-491: a restarted gate still waits out the gap from the kept kill time', async () => {
    const kept: number[] = [];
    const clock: KillClock = {
      read: () => kept.at(-1) ?? null,
      write: (at) => {
        kept.push(at);
      },
    };
    const first = await gate([WORKER], {}, 0, { killClock: clock });
    expect((await first.call('POST', '/kill/abc123def456')).status).toBe(200);
    expect(kept).toEqual([1_000_000]);
    // A new gate, as after a restart, 10 s later on the same clock.
    const second = await gate([WORKER], {}, 0, { killClock: clock });
    second.clock.t = 1_010_000;
    const res = await second.call('POST', '/kill/abc123def456');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('20');
    expect(second.calls.killed).toEqual([]);
    second.clock.t = 1_030_000;
    expect((await second.call('POST', '/kill/abc123def456')).status).toBe(200);
  });

  it('REQ-491: a kept time from the future counts as now, and a time that cannot be kept kills nothing', async () => {
    const ahead = await gate([WORKER], {}, 0, {
      killClock: { read: () => 9_000_000_000, write: () => undefined },
    });
    ahead.clock.t = 1_030_000;
    expect((await ahead.call('POST', '/kill/abc123def456')).status).toBe(200);
    const stuck = await gate([WORKER], {}, 0, {
      killClock: {
        read: () => null,
        write: () => {
          throw new Error('read-only file system');
        },
      },
    });
    const res = await stuck.call('POST', '/kill/abc123def456');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'gate_state_unavailable' });
    expect(stuck.calls.killed).toEqual([]);
  });

  it('REQ-491: the kill time file survives a new reader, and a missing or garbled file is handled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chaos-gate-'));
    try {
      const path = join(dir, 'last-kill');
      expect(fileKillClock(path).read()).toBeNull();
      fileKillClock(path).write(1_234_567);
      expect(fileKillClock(path).read()).toBe(1_234_567);
      writeFileSync(path, 'not a time');
      const before = Date.now();
      expect(fileKillClock(path).read()).toBeGreaterThanOrEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REQ-491: a kill of a container already gone hands the kept time back too', async () => {
    const kept: number[] = [500_000];
    const clock: KillClock = {
      read: () => kept.at(-1) ?? null,
      write: (at) => {
        kept.push(at);
      },
    };
    const g = await gate(
      [WORKER],
      { kill: () => Promise.reject(new DockerError('docker kill answered 404', 404)) },
      0,
      { killClock: clock },
    );
    expect((await g.call('POST', '/kill/abc123def456')).status).toBe(404);
    expect(kept).toEqual([500_000, 1_000_000, 500_000]);
  });

  it('D-1921: a first kill whose container is gone writes back a time long ago, so a restarted gate does not wait', async () => {
    const kept: number[] = [];
    const clock: KillClock = {
      read: () => kept.at(-1) ?? null,
      write: (at) => {
        kept.push(at);
      },
    };
    const gone = await gate(
      [WORKER],
      { kill: () => Promise.reject(new DockerError('docker kill answered 404', 404)) },
      0,
      { killClock: clock },
    );
    expect((await gone.call('POST', '/kill/abc123def456')).status).toBe(404);
    expect(kept).toEqual([1_000_000, 1]);
    expect(kept.every(Number.isFinite)).toBe(true);
    // The file clock reads the handed-back time as a real one, not as garbled.
    const dir = mkdtempSync(join(tmpdir(), 'chaos-gate-'));
    try {
      const path = join(dir, 'last-kill');
      fileKillClock(path).write(1);
      expect(fileKillClock(path).read()).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const restarted = await gate([WORKER], {}, 0, { killClock: clock });
    expect((await restarted.call('POST', '/kill/abc123def456')).status).toBe(200);
  });
});
