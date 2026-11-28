import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startSweeper } from '../../src/services/sweep-service.js';

const quiet = { warn: () => undefined, info: () => undefined };

describe('sweeper', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('REQ-129: sweeps every interval, and again at once while batches come back full', async () => {
    const answers = [3, 3, 1, 0];
    const calls: number[] = [];
    const sweeper = startSweeper({
      sweep: (limit) => {
        calls.push(limit);
        return Promise.resolve(answers.shift() ?? 0);
      },
      everyMs: 1_000,
      batch: 3,
      log: quiet,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    // 3 (full), 3 (full), 1: three statements in one tick.
    expect(calls).toEqual([3, 3, 3]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(4);
    await sweeper.stop();
  });

  it('REQ-129: a failed sweep is logged and the next tick still runs', async () => {
    const warned: string[] = [];
    let n = 0;
    const sweeper = startSweeper({
      sweep: () => {
        n += 1;
        return n === 1 ? Promise.reject(new Error('db down')) : Promise.resolve(0);
      },
      everyMs: 100,
      batch: 10,
      log: { warn: (_f, msg) => warned.push(msg), info: () => undefined },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(n).toBe(2);
    expect(warned).toEqual(['sweep failed']);
    await sweeper.stop();
  });

  it('REQ-129: stop waits for a running sweep and schedules no more', async () => {
    let release: () => void = () => undefined;
    let n = 0;
    const sweeper = startSweeper({
      sweep: () => {
        n += 1;
        return new Promise<number>((resolve) => {
          release = () => {
            resolve(0);
          };
        });
      },
      everyMs: 100,
      batch: 10,
      log: quiet,
    });
    await vi.advanceTimersByTimeAsync(100);
    let stopped = false;
    const stopping = sweeper.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(n).toBe(1);
  });
});
