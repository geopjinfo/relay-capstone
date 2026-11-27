import { CommitFailedError } from '@relay/db';
import { LeaseLostError, retryPolicy, type Lease } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { DrainDeadlineError, startPollLoop } from '../../../src/runner/poll-loop.js';
import type { LeaseService } from '../../../src/services/lease-service.js';

const log = pino({ level: 'silent' });
const retry = retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 });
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
  /** Each poison release: run, message, and the backoff for reclaim counts 1 and 3. */
  readonly poisoned: { runId: string; message: string; backoff: [number, number] }[];
}

function fakeLeases(queue: (Lease | Error)[]): FakeLeases {
  const released: string[] = [];
  const poisoned: FakeLeases['poisoned'] = [];
  const fake: FakeLeases = {
    settings: { owner: 'w', leaseMs: 1_000, heartbeatMs: 1_000, maxReclaims: 10 },
    claims: 0,
    released,
    poisoned,
    releasePoisoned: (l, message, backoffMs) => {
      poisoned.push({ runId: l.runId, message, backoff: [backoffMs(1), backoffMs(3)] });
      return Promise.resolve({ stepSeq: 2, reclaimCount: 1, delayMs: backoffMs(1) });
    },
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
      { pollMs: 5, concurrency: 2, retry },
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
      { pollMs: 10, concurrency: 1, maxBackoffMs: 40, retry },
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
      { pollMs: 5, concurrency: 1, retry },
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
      { pollMs: 5, concurrency: 1, retry },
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
      { pollMs: 5, concurrency: 2, retry },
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

  function isLogLine(v: unknown): v is { level: number; msg: string; step_seq?: number | null } {
    return typeof v === 'object' && v !== null && 'level' in v && 'msg' in v;
  }

  /** Runs one claimed lease through a handler that throws `err`; returns the fake and logs. */
  async function failWith(err: Error) {
    const leases = fakeLeases([lease('run_bad')]);
    const lines: { level: number; msg: string; step_seq?: number | null }[] = [];
    const logger = pino(
      { level: 'info' },
      {
        write: (line: string) => {
          const parsed: unknown = JSON.parse(line);
          if (isLogLine(parsed)) lines.push(parsed);
        },
      },
    );
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry },
      { leases, logger, random: () => 0.5, runHandler: () => Promise.reject(err) },
    );
    await tick(30);
    await loop.stop();
    return { leases, errors: lines.filter((l) => l.level >= 50) };
  }

  it('REQ-072: an unexpected runner error is logged once and released with backoff', async () => {
    const { leases, errors } = await failWith(new TypeError('x is undefined'));
    // Base delay 2 s at count 1 and 8 s at count 3, with the middle of the jitter range.
    expect(leases.poisoned).toEqual([
      {
        runId: 'run_bad',
        message: 'internal_error: TypeError: x is undefined',
        backoff: [1_500, 6_000],
      },
    ]);
    expect(errors).toMatchObject([{ msg: 'run handler failed', step_seq: 2 }]);
  });

  it('REQ-072: a database failure on a checkpoint is not a poison run', async () => {
    const { leases, errors } = await failWith(new CommitFailedError(new Error('reset')));
    expect(leases.poisoned).toEqual([]);
    expect(leases.released).toEqual([]);
    expect(errors).toMatchObject([{ msg: 'checkpoint failed on a database error' }]);
  });

  it('REQ-072: a lost lease is not a poison run', async () => {
    const { leases, errors } = await failWith(new LeaseLostError('run_bad', 1));
    expect(leases.poisoned).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('REQ-072: a long error message is cut so last_error stays readable', async () => {
    const { leases } = await failWith(new Error('y'.repeat(2_000)));
    expect(leases.poisoned[0]?.message).toHaveLength(500);
  });

  it('REQ-066: stop waits for a run that ends before the drain deadline and releases nothing', async () => {
    const leases = fakeLeases([lease('run_quick')]);
    let finished = false;
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry },
      {
        leases,
        logger: log,
        runHandler: async (_l, ctx) => {
          await tick(40);
          finished = !ctx.signal.aborted;
        },
      },
    );
    await tick(10);
    await loop.stop(1_000);
    expect({ finished, released: leases.released }).toEqual({ finished: true, released: [] });
  });

  it('REQ-066: at the drain deadline a held run is aborted and its lease handed back due now', async () => {
    const leases = fakeLeases([lease('run_slow')]);
    const reasons: unknown[] = [];
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry },
      {
        leases,
        logger: log,
        runHandler: (_l, ctx) =>
          new Promise<void>((r) => {
            ctx.signal.addEventListener('abort', () => {
              reasons.push(ctx.signal.reason);
              r();
            });
          }),
      },
    );
    await tick(10);
    const started = Date.now();
    await loop.stop(50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(reasons[0]).toBeInstanceOf(DrainDeadlineError);
    expect(leases.released).toEqual(['run_slow']);
  });
});
