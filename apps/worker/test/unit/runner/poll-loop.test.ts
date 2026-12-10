import { CommitFailedError } from '@relay/db';
import { DatabaseFailureError, LeaseLostError, retryPolicy, type Lease } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { DrainDeadlineError, startPollLoop } from '../../../src/runner/poll-loop.js';
import type { ClaimedLease, LeaseService } from '../../../src/services/lease-service.js';
import { leaseOrg, workerScope } from '../../../src/tenancy/worker-scope.js';

const log = pino({ level: 'silent' });
const retry = retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lease = (runId: string, workspaceId = 'ws_default'): ClaimedLease => ({
  runId,
  leaseVersion: 1,
  owner: 'w',
  leaseMs: 1_000,
  reclaimed: false,
  workspaceId,
});

interface FakeLeases extends LeaseService {
  claims: number;
  readonly batchLimits: number[];
  readonly released: string[];
  /** Each poison release: run, message, and the backoff for reclaim counts 1 and 3. */
  readonly poisoned: { runId: string; message: string; backoff: [number, number] }[];
  /** 'beat' and 'release' in the order they happened. */
  readonly events: string[];
  failRelease?: Error;
  /** Each release after a database failure: run, message, and the backoff at reclaim count 1. */
  readonly dbReleases: { runId: string; message: string; backoff: number }[];
  /** Attempts answer in order; past the end each attempt releases. null means the lease was gone. */
  dbReleaseAnswers: (Error | null)[];
}

function fakeLeases(queue: (ClaimedLease | Error)[]): FakeLeases {
  const released: string[] = [];
  const poisoned: FakeLeases['poisoned'] = [];
  const fake: FakeLeases = {
    settings: { owner: 'w', leaseMs: 1_000, heartbeatMs: 1_000, maxReclaims: 10 },
    claims: 0,
    batchLimits: [],
    claimMany: (limit: number) => {
      fake.batchLimits.push(limit);
      return Promise.resolve(
        queue.splice(0, limit).filter((entry): entry is ClaimedLease => !(entry instanceof Error)),
      );
    },
    released,
    poisoned,
    events: [],
    dbReleases: [],
    dbReleaseAnswers: [],
    releaseAfterDatabaseFailure: (l, message, backoffMs) => {
      fake.dbReleases.push({ runId: l.runId, message, backoff: backoffMs(1) });
      fake.events.push('db-release');
      const answer = fake.dbReleaseAnswers.shift();
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(
        answer === null
          ? null
          : { stepSeq: 2, stepOpen: true, reclaimCount: 1, delayMs: backoffMs(1) },
      );
    },
    releasePoisoned: (l, message, backoffMs) => {
      poisoned.push({ runId: l.runId, message, backoff: [backoffMs(1), backoffMs(3)] });
      fake.events.push('release');
      return fake.failRelease === undefined
        ? Promise.resolve({ stepSeq: 2, stepOpen: true, reclaimCount: 1, delayMs: backoffMs(1) })
        : Promise.reject(fake.failRelease);
    },
    claim: () => {
      fake.claims += 1;
      const next = queue.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? null);
    },
    heartbeat: () => {
      fake.events.push('beat');
      return Promise.resolve();
    },
    release: (l: Lease) => {
      released.push(l.runId);
      return Promise.resolve();
    },
  };
  return fake;
}

describe('poll loop', () => {
  it("REQ-714: a run's handler and heartbeats act in the run's own workspace", async () => {
    const leases = fakeLeases([lease('run_a', 'ws_a'), lease('run_b', 'ws_b')]);
    const beats: string[] = [];
    leases.heartbeat = () => {
      beats.push(workerScope());
      return Promise.resolve();
    };
    const seen: string[] = [];
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 2, retry },
      {
        leases: { ...leases, settings: { ...leases.settings, heartbeatMs: 5 } },
        logger: log,
        runHandler: async (l) => {
          seen.push(`${l.runId}:${workerScope()}`);
          await tick(30);
        },
      },
    );
    await tick(80);
    await loop.stop();
    expect(seen.sort()).toEqual(['run_a:ws_a', 'run_b:ws_b']);
    expect(beats.length).toBeGreaterThan(0);
    expect(beats.every((ws) => ws === 'ws_a' || ws === 'ws_b')).toBe(true);
  });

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

  it('REQ-645: a batch fills only free slots, including when a single slot frees', async () => {
    const leases = fakeLeases([lease('a'), lease('b'), lease('c'), lease('d')]);
    const finish = new Map<string, () => void>();
    const loop = startPollLoop(
      { pollMs: 60_000, concurrency: 3, claimBatch: 2, retry },
      {
        leases,
        logger: log,
        runHandler: (l, { signal }) =>
          new Promise<void>((resolve) => {
            finish.set(l.runId, resolve);
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          }),
      },
    );
    try {
      await vi.waitFor(() => {
        expect(loop.active()).toBe(3);
      });
      expect(leases.batchLimits).toEqual([2, 1]);
      finish.get('a')?.();
      await vi.waitFor(() => {
        expect(finish.has('d')).toBe(true);
      });
      expect(leases.batchLimits).toEqual([2, 1, 1]);
      expect(loop.active()).toBe(3);
      expect(leases.claims).toBe(0);
    } finally {
      await loop.stop();
    }
  });

  it('REQ-645: stop returns every lease from an in-flight batch', async () => {
    const leases = fakeLeases([]);
    let returnBatch: ((leases: ClaimedLease[]) => void) | undefined;
    leases.claimMany = () =>
      new Promise((resolve) => {
        returnBatch = resolve;
      });
    const handler = vi.fn(() => Promise.resolve());
    const loop = startPollLoop(
      { pollMs: 60_000, concurrency: 3, claimBatch: 3, retry },
      { leases, logger: log, runHandler: handler },
    );
    const stopped = loop.stop();
    returnBatch?.([lease('a'), lease('b'), lease('c')]);
    await stopped;
    expect(leases.released).toEqual(['a', 'b', 'c']);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([0, 50])(
    'REQ-645: a NOTIFY wake with %i ms jitter uses the injected random only when enabled',
    async (wakeJitterMs) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const leases = fakeLeases([]);
      const random = vi.fn(() => 0.5);
      const loop = startPollLoop(
        { pollMs: 60_000, concurrency: 1, wakeJitterMs, retry },
        { leases, logger: log, random, runHandler: () => Promise.resolve() },
      );
      try {
        await vi.advanceTimersByTimeAsync(0);
        loop.wake();
        if (wakeJitterMs > 0) {
          await vi.advanceTimersByTimeAsync(24);
          expect(leases.claims).toBe(1);
          await vi.advanceTimersByTimeAsync(1);
        } else {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(leases.claims).toBe(2);
        expect(random).toHaveBeenCalledTimes(wakeJitterMs > 0 ? 1 : 0);
      } finally {
        await loop.stop();
        vi.useRealTimers();
      }
    },
  );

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
    const again: ClaimedLease = { ...first, leaseVersion: 2, reclaimed: true };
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
  async function failWith(
    err: Error,
    opts: {
      failRelease?: Error;
      abortFirst?: boolean;
      heartbeatMs?: number;
      dbReleaseAnswers?: (Error | null)[];
      leaseMs?: number;
      waitMs?: number;
    } = {},
  ) {
    const leases = fakeLeases([lease('run_bad')]);
    if (opts.failRelease !== undefined) leases.failRelease = opts.failRelease;
    if (opts.dbReleaseAnswers !== undefined) leases.dbReleaseAnswers = [...opts.dbReleaseAnswers];
    if (opts.leaseMs !== undefined) {
      Object.assign(leases, { settings: { ...leases.settings, leaseMs: opts.leaseMs } });
    }
    if (opts.heartbeatMs !== undefined) {
      Object.assign(leases, { settings: { ...leases.settings, heartbeatMs: opts.heartbeatMs } });
    }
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
    let runnerErrors = 0;
    let leasesLost = 0;
    let handedBack = 0;
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry },
      {
        leases,
        logger,
        random: () => 0.5,
        metrics: {
          runnerError: () => {
            runnerErrors += 1;
          },
          leaseLost: () => {
            leasesLost += 1;
          },
          leaseHandedBack: () => {
            handedBack += 1;
          },
        },
        runHandler: async (_l, ctx) => {
          if (opts.abortFirst === true) {
            await new Promise((r) => {
              ctx.signal.addEventListener('abort', r);
            });
          } else if (opts.heartbeatMs !== undefined) {
            await tick(opts.heartbeatMs * 4);
          }
          throw err;
        },
      },
    );
    await tick(opts.waitMs ?? (opts.heartbeatMs === undefined ? 30 : opts.heartbeatMs * 8));
    await loop.stop();
    return {
      leases,
      lines,
      errors: lines.filter((l) => l.level >= 50),
      runnerErrors,
      leasesLost,
      handedBack,
    };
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

  it('REQ-082: relay_runner_errors_total counts poison catches only', async () => {
    expect((await failWith(new TypeError('x is undefined'))).runnerErrors).toBe(1);
    expect((await failWith(new CommitFailedError(new Error('reset')))).runnerErrors).toBe(0);
    expect((await failWith(new LeaseLostError('run_bad', 1))).runnerErrors).toBe(0);
    expect((await failWith(new Error('unwinding'), { abortFirst: true })).runnerErrors).toBe(0);
  });

  it('REQ-209: relay_lease_lost_total counts lost leases only', async () => {
    expect((await failWith(new LeaseLostError('run_bad', 1))).leasesLost).toBe(1);
    expect((await failWith(new TypeError('x is undefined'))).leasesLost).toBe(0);
    expect((await failWith(new CommitFailedError(new Error('reset')))).leasesLost).toBe(0);
  });

  it('REQ-209: a loss seen by the heartbeat and then by the checkpoint counts once', async () => {
    const leases = fakeLeases([lease('run_lost')]);
    Object.assign(leases, {
      settings: { ...leases.settings, heartbeatMs: 5 },
      heartbeat: (l: Lease) => Promise.reject(new LeaseLostError(l.runId, l.leaseVersion)),
    });
    let leasesLost = 0;
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry },
      {
        leases,
        logger: log,
        metrics: {
          runnerError: () => undefined,
          leaseLost: () => {
            leasesLost += 1;
          },
          leaseHandedBack: () => undefined,
        },
        runHandler: async (l, ctx) => {
          await new Promise((r) => {
            ctx.signal.addEventListener('abort', r);
          });
          throw new LeaseLostError(l.runId, l.leaseVersion);
        },
      },
    );
    await tick(60);
    await loop.stop();
    expect(leasesLost).toBe(1);
  });

  it('REQ-072: a database failure on a checkpoint is not a poison run', async () => {
    const { leases, errors, runnerErrors } = await failWith(
      new CommitFailedError(new Error('reset')),
    );
    expect(leases.poisoned).toEqual([]);
    expect(leases.released).toEqual([]);
    expect(runnerErrors).toBe(0);
    expect(errors).toMatchObject([{ msg: 'checkpoint failed on a database error' }]);
  });

  it('REQ-646: a checkpoint that fails on a database error hands its lease back with a counted reclaim', async () => {
    const { leases, lines, handedBack, runnerErrors } = await failWith(
      new CommitFailedError(new Error('reset')),
    );
    // A hand-back counts a reclaim in relay_lease_reclaims_total, and is not a runner error.
    expect(handedBack).toBe(1);
    expect(runnerErrors).toBe(0);
    // Base 2 s at count 1 with the middle of the jitter range, as a poison release.
    expect(leases.dbReleases).toEqual([
      {
        runId: 'run_bad',
        message:
          'database_failure: CommitFailedError: COMMIT failed; the transaction outcome is unknown',
        backoff: 1_500,
      },
    ]);
    expect(lines.map((l) => l.msg)).toContain('run released after a database failure');
  });

  it('REQ-646: the release is retried on a fresh connection until the database answers', async () => {
    const down = new DatabaseFailureError('database failure: connect ECONNREFUSED');
    const { leases, lines } = await failWith(new CommitFailedError(new Error('reset')), {
      dbReleaseAnswers: [down, down],
      waitMs: 600,
    });
    expect(leases.dbReleases).toHaveLength(3);
    expect(lines.map((l) => l.msg)).toContain('run released after a database failure');
  });

  it('REQ-646: past the lease the worker stops trying and leaves the lease to lapse', async () => {
    const down = new DatabaseFailureError('database failure: connect ECONNREFUSED');
    const { leases, lines } = await failWith(new CommitFailedError(new Error('reset')), {
      dbReleaseAnswers: Array.from({ length: 50 }, () => down),
      leaseMs: 250,
      waitMs: 700,
    });
    // 100 ms, then 200 ms: a third wait would end past the 250 ms deadline.
    expect(leases.dbReleases).toHaveLength(2);
    expect(lines.map((l) => l.msg)).toContain(
      'release after a database failure gave up; the lease will lapse',
    );
  });

  it('REQ-646: a lease already gone, or an error that is not the database, ends the attempt at once', async () => {
    const gone = await failWith(new CommitFailedError(new Error('reset')), {
      dbReleaseAnswers: [null],
    });
    expect(gone.leases.dbReleases).toHaveLength(1);
    expect(gone.lines.map((l) => l.msg)).toContain('lease already gone after a database failure');
    const bug = await failWith(new CommitFailedError(new Error('reset')), {
      dbReleaseAnswers: [new TypeError('bad row')],
      waitMs: 300,
    });
    expect(bug.leases.dbReleases).toHaveLength(1);
    expect(bug.runnerErrors).toBe(1);
    expect(bug.handedBack).toBe(0);
    expect(bug.errors.map((l) => l.msg)).toContain(
      'release after a database failure failed; the lease will lapse',
    );
  });

  it('REQ-646: stop ends the release retries without waiting out the lease', async () => {
    const leases = fakeLeases([lease('run_bad')]);
    leases.dbReleaseAnswers = Array.from({ length: 50 }, () => new DatabaseFailureError('down'));
    Object.assign(leases, { settings: { ...leases.settings, leaseMs: 60_000 } });
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry },
      {
        leases,
        logger: log,
        random: () => 0.5,
        runHandler: () => Promise.reject(new CommitFailedError(new Error('reset'))),
      },
    );
    await tick(30);
    const started = Date.now();
    await loop.stop();
    expect(Date.now() - started).toBeLessThan(500);
    expect(leases.dbReleases.length).toBeGreaterThanOrEqual(1);
  });

  it('REQ-646: no heartbeat runs once the release after a database failure has started', async () => {
    const { leases } = await failWith(new CommitFailedError(new Error('reset')), {
      heartbeatMs: 5,
    });
    expect(leases.events).toContain('beat');
    expect(leases.events.at(-1)).toBe('db-release');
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

  it('REQ-072: an HTTP client socket error outside a transaction is a poison run, not a database failure', async () => {
    const socket = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const { leases } = await failWith(new TypeError('fetch failed', { cause: socket }));
    expect(leases.poisoned.map((p) => p.message)).toEqual([
      'internal_error: TypeError: fetch failed',
    ]);
  });

  it('REQ-072: an error while a stop abort unwinds is not counted as poison', async () => {
    const { leases, errors } = await failWith(new Error('aborted'), { abortFirst: true });
    expect(leases.poisoned).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('REQ-072: a failed poison release still logs exactly one error line, with its cause', async () => {
    const { errors } = await failWith(new Error('bug'), { failRelease: new Error('commit lost') });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      msg: 'run handler failed',
      release_err: { type: 'Error', message: 'commit lost' },
    });
  });

  it('REQ-072: no heartbeat runs once the poison release has started', async () => {
    const { leases } = await failWith(new Error('bug'), { heartbeatMs: 5 });
    expect(leases.events).toContain('beat');
    expect(leases.events.at(-1)).toBe('release');
  });

  it('REQ-072: a NUL in the error message is dropped so last_error can be stored', async () => {
    const { leases } = await failWith(new Error('bad\u0000byte'));
    expect(leases.poisoned[0]?.message).toBe('internal_error: Error: badbyte');
  });

  it('REQ-236: a wake ends the idle wait, and a wake during a claim skips the next one', async () => {
    const leases = fakeLeases([]);
    let release: (() => void) | undefined;
    const claim = leases.claim.bind(leases);
    let holdNext = false;
    leases.claim = () => {
      if (!holdNext) return claim();
      holdNext = false;
      return new Promise((resolve) => {
        release = () => {
          leases.claims += 1;
          resolve(null);
        };
      });
    };
    const loop = startPollLoop(
      { pollMs: 60_000, concurrency: 1, retry },
      { leases, logger: log, runHandler: () => Promise.resolve() },
    );
    await tick(20);
    expect(leases.claims).toBe(1);
    // Idle for a minute: the wake claims now.
    holdNext = true;
    loop.wake();
    await tick(20);
    // A claim is in flight: a wake now must not be lost to the idle that follows it.
    loop.wake();
    release?.();
    await tick(20);
    expect(leases.claims).toBe(3);
    // And then it sleeps again: no spin.
    await tick(50);
    expect(leases.claims).toBe(3);
    await loop.stop();
  });

  it('REQ-236: a wake neither cuts a claim-error backoff short nor spins a full worker', async () => {
    const failing = fakeLeases([new Error('db down')]);
    const backingOff = startPollLoop(
      { pollMs: 100, concurrency: 1, retry, maxBackoffMs: 60_000 },
      { leases: failing, logger: log, runHandler: () => Promise.resolve() },
    );
    await tick(20);
    expect(failing.claims).toBe(1);
    for (let i = 0; i < 5; i += 1) backingOff.wake();
    await tick(50);
    // Still inside the 200 ms backoff: the wakes added no claim.
    expect(failing.claims).toBe(1);
    await backingOff.stop();

    let release: (() => void) | undefined;
    const full = fakeLeases([lease('run_a')]);
    const busy = startPollLoop(
      { pollMs: 60_000, concurrency: 1, retry },
      {
        leases: full,
        logger: log,
        runHandler: () =>
          new Promise<void>((r) => {
            release = r;
          }),
      },
    );
    await tick(20);
    expect(full.claims).toBe(1);
    for (let i = 0; i < 5; i += 1) busy.wake();
    await tick(30);
    // Holding its one run, it doesn't claim on a wake.
    expect(full.claims).toBe(1);
    release?.();
    await tick(20);
    // The freed slot claims once, then it sleeps.
    expect(full.claims).toBe(2);
    await busy.stop();
  });
});

describe('poll loop org (REQ-719 part two)', () => {
  it("REQ-719: a run's handler runs under its lease's org, and a lease without one has none", async () => {
    const leases = fakeLeases([
      { ...lease('run_t', 'ws_trial'), orgId: 'org_trial' },
      lease('run_x', 'ws_x'),
    ]);
    const seen: string[] = [];
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 2, retry },
      {
        leases,
        logger: log,
        runHandler: async (l) => {
          await tick(1);
          seen.push(`${l.runId}:${leaseOrg() ?? 'none'}`);
        },
      },
    );
    await tick(60);
    await loop.stop();
    expect(seen.sort()).toEqual(['run_t:org_trial', 'run_x:none']);
  });
});
