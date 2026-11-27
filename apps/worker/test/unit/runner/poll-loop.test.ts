import { LeaseLostError, type Lease } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { startPollLoop } from '../../../src/runner/poll-loop.js';
import type { LeaseService } from '../../../src/services/lease-service.js';

const log = pino({ level: 'silent' });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lease = (runId: string): Lease => ({
  runId,
  leaseVersion: 1,
  owner: 'w',
  leaseMs: 1_000,
  reclaimed: false,
});

interface FakeLeases extends LeaseService {
  claims: number;
  readonly released: string[];
}

function fakeLeases(queue: (Lease | Error)[]): FakeLeases {
  const released: string[] = [];
  const fake: FakeLeases = {
    settings: { owner: 'w', leaseMs: 1_000, heartbeatMs: 1_000, maxReclaims: 10 },
    claims: 0,
    released,
    claim: () => {
      fake.claims += 1;
      const next = queue.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? null);
    },
    heartbeat: () => Promise.resolve(),
    release: (l: Lease) => {
      released.push(l.runId);
      return Promise.resolve();
    },
  };
  return fake;
}

describe('poll loop', () => {
  it('REQ-007: holds at most WORKER_CONCURRENCY runs and claims again when a slot frees', async () => {
    const leases = fakeLeases([lease('run_a'), lease('run_b'), lease('run_c')]);
    let running = 0;
    let peak = 0;
    const seen: string[] = [];
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 2 },
      {
        leases,
        logger: log,
        runHandler: async (l) => {
          seen.push(l.runId);
          running += 1;
          peak = Math.max(peak, running);
          await tick(30);
          running -= 1;
        },
      },
    );
    await tick(120);
    await loop.stop();
    expect(seen).toEqual(['run_a', 'run_b', 'run_c']);
    expect(peak).toBe(2);
  });

  it('REQ-074: a failed claim backs off instead of spinning, then recovers', async () => {
    const leases = fakeLeases([
      new Error('connect timeout'),
      new Error('connect timeout'),
      lease('run_a'),
    ]);
    const seen: string[] = [];
    const loop = startPollLoop(
      { pollMs: 10, concurrency: 1, maxBackoffMs: 40 },
      {
        leases,
        logger: log,
        runHandler: (l) => {
          seen.push(l.runId);
          return Promise.resolve();
        },
      },
    );
    await tick(30);
    expect(leases.claims).toBeLessThanOrEqual(2);
    await tick(120);
    await loop.stop();
    expect(seen).toEqual(['run_a']);
  });

  it('REQ-104: a lost lease ends that run only; the loop keeps claiming', async () => {
    const leases = fakeLeases([lease('run_lost'), lease('run_next')]);
    const seen: string[] = [];
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1 },
      {
        leases,
        logger: log,
        runHandler: (l) => {
          seen.push(l.runId);
          return l.runId === 'run_lost'
            ? Promise.reject(new LeaseLostError(l.runId, l.leaseVersion))
            : Promise.resolve();
        },
      },
    );
    await tick(60);
    await loop.stop();
    expect(seen).toEqual(['run_lost', 'run_next']);
  });

  it('REQ-007: stop aborts held runs and waits for their handlers', async () => {
    const leases = fakeLeases([lease('run_a')]);
    let aborted = false;
    let settled = false;
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1 },
      {
        leases,
        logger: log,
        runHandler: async (_l, ctx) => {
          await new Promise<void>((r) => {
            ctx.signal.addEventListener('abort', () => {
              r();
            });
          });
          aborted = true;
          await tick(10);
          settled = true;
        },
      },
    );
    await tick(20);
    expect(loop.active()).toBe(1);
    await loop.stop();
    expect({ aborted, settled, active: loop.active() }).toEqual({
      aborted: true,
      settled: true,
      active: 0,
    });
  });
  it('REQ-007: reclaiming its own lapsed run keeps both handlers counted until each ends', async () => {
    const first = lease('run_a');
    const again: Lease = { ...first, leaseVersion: 2, reclaimed: true };
    const leases = fakeLeases([first, again, lease('run_b')]);
    let finishFirst = (): void => undefined;
    let finishAgain = (): void => undefined;
    const seen: string[] = [];
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 2 },
      {
        leases,
        logger: log,
        runHandler: (l) => {
          seen.push(`${l.runId}:${String(l.leaseVersion)}`);
          return new Promise<void>((r) => {
            if (l.runId !== 'run_a') r();
            else if (l.leaseVersion === 1) finishFirst = r;
            else finishAgain = r;
          });
        },
      },
    );
    await tick(30);
    expect(loop.active()).toBe(2);
    // The old handler ends; only its own slot frees, so run_b gets claimed into it.
    finishFirst();
    await tick(30);
    expect(seen).toEqual(['run_a:1', 'run_a:2', 'run_b:1']);
    expect(loop.active()).toBe(1);
    finishAgain();
    await loop.stop();
  });
});
