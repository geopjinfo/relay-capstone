import type { RateLimitBuckets } from '@relay/platform';
import { describe, expect, it, vi } from 'vitest';
import { failoverBuckets } from '../../src/failover.js';

function buckets(hits: number) {
  const hit = vi.fn(() => Promise.resolve({ hits, windowLeftSeconds: 30 }));
  const sweep = vi.fn(() => Promise.resolve(7));
  const store: RateLimitBuckets = { hit, sweep };
  return { store, hit, sweep };
}

describe('failoverBuckets', () => {
  it('REQ-587: counts in Redis while it answers', async () => {
    const primary = buckets(1);
    const fallback = buckets(9);
    const onFallback = vi.fn();
    const limiter = failoverBuckets(primary.store, fallback.store, { onFallback });
    expect(await limiter.hit('api_key', 'k', 60)).toEqual({ hits: 1, windowLeftSeconds: 30 });
    expect(primary.hit).toHaveBeenCalledWith('api_key', 'k', 60);
    expect(fallback.hit).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('REQ-587: a Redis failure counts in Postgres and skips Redis until the retry delay passes', async () => {
    let time = 1_000;
    const primary = buckets(1);
    const failure = new Error('offline');
    primary.hit.mockRejectedValueOnce(failure);
    const fallback = buckets(9);
    const onFallback = vi.fn();
    const limiter = failoverBuckets(primary.store, fallback.store, {
      onFallback,
      retryAfterMs: 500,
      now: () => time,
    });

    expect(await limiter.hit('hook_ip', '192.0.2.1', 60)).toEqual({
      hits: 9,
      windowLeftSeconds: 30,
    });
    expect(onFallback).toHaveBeenCalledWith(failure);

    time += 499;
    await limiter.hit('hook_ip', '192.0.2.1', 60);
    expect(primary.hit).toHaveBeenCalledTimes(1);
    expect(fallback.hit).toHaveBeenCalledTimes(2);

    time += 1;
    expect((await limiter.hit('hook_ip', '192.0.2.1', 60)).hits).toBe(1);
    expect(primary.hit).toHaveBeenCalledTimes(2);
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('REQ-587: the sweep runs on the Postgres buckets written during an outage', async () => {
    const primary = buckets(1);
    const fallback = buckets(9);
    const limiter = failoverBuckets(primary.store, fallback.store, { onFallback: vi.fn() });
    expect(await limiter.sweep(120, 500)).toBe(7);
    expect(fallback.sweep).toHaveBeenCalledWith(120, 500);
    expect(primary.sweep).not.toHaveBeenCalled();
  });

  it('REQ-587: by default a failure skips Redis for one second', async () => {
    let time = 0;
    const primary = buckets(1);
    primary.hit.mockRejectedValueOnce(new Error('offline'));
    const fallback = buckets(9);
    const limiter = failoverBuckets(primary.store, fallback.store, {
      onFallback: vi.fn(),
      now: () => time,
    });
    await limiter.hit('api_key', 'k', 60);
    time = 999;
    expect((await limiter.hit('api_key', 'k', 60)).hits).toBe(9);
    time = 1_000;
    expect((await limiter.hit('api_key', 'k', 60)).hits).toBe(1);
  });
});
