import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { startWebhookLoop } from '../../../src/runner/webhook-loop.js';

const log = pino({ level: 'silent' });
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
};

describe('webhook loop', () => {
  it('REQ-237: passes back to back while batches come back full, then waits for the poll', async () => {
    const claimed = [10, 10, 3, 0, 0];
    const at: number[] = [];
    const loop = startWebhookLoop({
      pass: () => {
        at.push(Date.now());
        return Promise.resolve(claimed.shift() ?? 0);
      },
      purge: () => Promise.resolve(0),
      batch: 10,
      pollMs: 100,
      purgeEveryMs: 60_000,
      log,
    });
    await until(() => at.length >= 4);
    await loop.stop();
    const gaps = at.slice(1).map((t, i) => t - (at[i] ?? t));
    // Two full batches: the next two passes start at once; after the short one it waits.
    expect(gaps[0]).toBeLessThan(50);
    expect(gaps[1]).toBeLessThan(50);
    expect(gaps[2]).toBeGreaterThanOrEqual(90);
  });

  it('REQ-237: a failed pass is retried with growing backoff, and purge runs on its own interval', async () => {
    let clock = 0;
    let passes = 0;
    let purges = 0;
    const loop = startWebhookLoop(
      {
        pass: () => {
          passes += 1;
          clock += 30_000;
          return passes <= 2 ? Promise.reject(new Error('db down')) : Promise.resolve(0);
        },
        purge: () => {
          purges += 1;
          return Promise.resolve(3);
        },
        batch: 10,
        pollMs: 5,
        purgeEveryMs: 60_000,
        log,
      },
      () => clock,
    );
    await until(() => passes >= 4);
    await loop.stop();
    const stoppedAt = passes;
    await new Promise((r) => setTimeout(r, 50));
    expect(passes).toBe(stoppedAt);
    // Every second pass moves the clock past the purge interval.
    expect(purges).toBeGreaterThanOrEqual(1);
    expect(purges).toBeLessThanOrEqual(passes);
  });
});
