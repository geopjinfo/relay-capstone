import { describe, expect, it } from 'vitest';
import type { RateLimitRepository, RateScope } from '@relay/db';
import { createRateLimiter, DEFAULT_RATE_LIMITS } from '../../../src/lib/rate-limiter.js';

/** An in-memory bucket store with one endless window, and a log of sweeps. */
function fakeRepo(opts: { sweepFails?: boolean } = {}) {
  const hits = new Map<string, number>();
  const sweeps: [number, number][] = [];
  const repo: RateLimitRepository = {
    hit(scope, id) {
      const k = `${scope}:${id}`;
      const next = (hits.get(k) ?? 0) + 1;
      hits.set(k, next);
      return Promise.resolve({ hits: next, windowLeftSeconds: 42 });
    },
    sweep(olderThan, limit) {
      sweeps.push([olderThan, limit]);
      return opts.sweepFails === true ? Promise.reject(new Error('down')) : Promise.resolve(0);
    },
  };
  return { repo, sweeps };
}

describe('rate limiter', () => {
  it('REQ-260: allows up to the scope limit, then refuses with the window time left', async () => {
    const { repo } = fakeRepo();
    const limited: RateScope[] = [];
    const limiter = createRateLimiter({
      repo,
      policy: { windowSeconds: 60, limits: { hook_ip: 2, hook_workflow: 5, api_key: 1 } },
      onLimited: (s) => limited.push(s),
      sweepEvery: 0,
    });
    expect(await limiter.check('hook_ip', 'a')).toEqual({ allowed: true });
    expect(await limiter.check('hook_ip', 'a')).toEqual({ allowed: true });
    expect(await limiter.check('hook_ip', 'a')).toEqual({ allowed: false, retryAfterSeconds: 42 });
    expect(await limiter.check('hook_ip', 'b')).toEqual({ allowed: true });
    expect(await limiter.check('api_key', 'a')).toEqual({ allowed: true });
    expect(await limiter.check('api_key', 'a')).toMatchObject({ allowed: false });
    expect(limited).toEqual(['hook_ip', 'api_key']);
  });

  it('REQ-260: every Nth check sweeps buckets idle for two windows, and a failed sweep is only logged', async () => {
    const { repo, sweeps } = fakeRepo({ sweepFails: true });
    const warned: object[] = [];
    const limiter = createRateLimiter({
      repo,
      policy: DEFAULT_RATE_LIMITS,
      sweepEvery: 3,
      log: { warn: (obj) => warned.push(obj) },
    });
    for (let i = 0; i < 7; i++) {
      expect(await limiter.check('hook_workflow', `wf_${String(i)}`)).toEqual({ allowed: true });
    }
    expect(sweeps).toEqual([
      [120, 100],
      [120, 100],
    ]);
    await new Promise((r) => setImmediate(r));
    expect(warned).toHaveLength(2);
  });

  it('REQ-260: the defaults are a one-minute window with hooks per address under hooks per workflow', () => {
    expect(DEFAULT_RATE_LIMITS).toEqual({
      windowSeconds: 60,
      limits: { hook_ip: 300, hook_workflow: 600, api_key: 600 },
    });
  });
});
