import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import type { RateLimitRepository, RateScope } from '@relay/db';
import { DatabaseFailureError } from '@relay/engine';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import type { TriggerController } from '../../../src/controllers/trigger-controller.js';
import {
  addressBucket,
  createRateLimiter,
  DEFAULT_RATE_LIMITS,
  DEFAULT_SWEEP_EVERY,
  SWEEP_BATCH,
  type RateLimiter,
} from '../../../src/lib/rate-limiter.js';
import { mapDatabaseFailures } from '../../../src/adapters/rate-limit-buckets.js';
import { webhookRoutes } from '../../../src/routes/trigger-routes.js';

/** An in-memory bucket store with one endless window, and a log of sweeps. */
function fakeRepo(opts: { sweepFails?: boolean; sweepDeletes?: number[] } = {}) {
  const hits = new Map<string, number>();
  const sweeps: [number, number][] = [];
  const deletes = [...(opts.sweepDeletes ?? [])];
  const repo: RateLimitRepository = {
    hit(scope, id) {
      const k = `${scope}:${id}`;
      const next = (hits.get(k) ?? 0) + 1;
      hits.set(k, next);
      return Promise.resolve({ hits: next, windowLeftSeconds: 42 });
    },
    sweep(olderThan, limit) {
      sweeps.push([olderThan, limit]);
      return opts.sweepFails === true
        ? Promise.reject(new Error('down'))
        : Promise.resolve(deletes.shift() ?? 0);
    },
  };
  return { repo, sweeps };
}

const settle = () => new Promise((r) => setImmediate(r));

describe('rate limiter', () => {
  it('REQ-260: allows up to the scope limit, then refuses with the window time left', async () => {
    const { repo } = fakeRepo();
    const limited: RateScope[] = [];
    const limiter = createRateLimiter({
      repo,
      policy: {
        windowSeconds: 60,
        limits: { hook_ip: 2, hook_workflow: 5, api_key: 1, session: 3, org: 4 },
      },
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

  it('REQ-430: checks the effective quota each time without reopening the bucket', async () => {
    const { repo } = fakeRepo();
    let limit = 2;
    const limiter = createRateLimiter({
      repo,
      policy: DEFAULT_RATE_LIMITS,
      limitFor: () => Promise.resolve(limit),
      sweepEvery: 0,
    });
    expect(await limiter.check('hook_ip', 'a')).toEqual({ allowed: true });
    limit = 1;
    expect(await limiter.check('hook_ip', 'a')).toMatchObject({ allowed: false });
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
      await settle();
    }
    expect(sweeps).toEqual([
      [120, SWEEP_BATCH],
      [120, SWEEP_BATCH],
    ]);
    expect(warned).toHaveLength(2);
  });

  it('REQ-260: a sweep that deletes a full batch goes again until one comes back short', async () => {
    const { repo, sweeps } = fakeRepo({ sweepDeletes: [SWEEP_BATCH, SWEEP_BATCH, 7] });
    const limiter = createRateLimiter({ repo, policy: DEFAULT_RATE_LIMITS, sweepEvery: 1 });
    await limiter.check('hook_ip', 'a');
    for (let i = 0; i < 5; i++) await settle();
    expect(sweeps).toHaveLength(3);
  });

  it('REQ-260: by default a sweep starts every 500th check on a process', async () => {
    expect(DEFAULT_SWEEP_EVERY).toBe(500);
    const { repo, sweeps } = fakeRepo();
    const limiter = createRateLimiter({ repo, policy: DEFAULT_RATE_LIMITS });
    for (let i = 0; i < 499; i++) await limiter.check('hook_ip', `a${String(i)}`);
    expect(sweeps).toHaveLength(0);
    await limiter.check('hook_ip', 'last');
    expect(sweeps).toHaveLength(1);
  });

  it('REQ-260: the defaults are a one-minute window with hooks per address under hooks per workflow', () => {
    expect(DEFAULT_RATE_LIMITS).toEqual({
      windowSeconds: 60,
      limits: { hook_ip: 300, hook_workflow: 600, api_key: 600, session: 1_200, org: 6_000 },
    });
  });

  it('REQ-787: a signed-in user gets 1200 requests a minute by default, in a bucket apart from keys', async () => {
    const { repo } = fakeRepo();
    const limiter = createRateLimiter({
      repo,
      policy: { ...DEFAULT_RATE_LIMITS, limits: { ...DEFAULT_RATE_LIMITS.limits, session: 1 } },
      sweepEvery: 0,
    });
    expect(DEFAULT_RATE_LIMITS.limits.session).toBe(1_200);
    expect(await limiter.check('session', 'usr_1')).toEqual({ allowed: true });
    expect(await limiter.check('session', 'usr_1')).toEqual({
      allowed: false,
      retryAfterSeconds: 42,
    });
    expect(await limiter.check('api_key', 'usr_1')).toEqual({ allowed: true });
  });

  it('REQ-260: a lost database in a check is DatabaseFailureError; any other error passes through', async () => {
    const lost = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const bug = new Error('a bug');
    let next: Error = lost;
    const repo = mapDatabaseFailures({
      hit: () => Promise.reject(next),
      sweep: () => Promise.reject(next),
    });
    await expect(repo.hit('hook_ip', 'a', 60)).rejects.toBeInstanceOf(DatabaseFailureError);
    await expect(repo.sweep(60, 10)).rejects.toBeInstanceOf(DatabaseFailureError);
    next = bug;
    await expect(repo.hit('hook_ip', 'a', 60)).rejects.toBe(bug);
  });
});

describe('client address buckets', () => {
  it('REQ-260: IPv4 is the address, IPv6 its /64, and a mapped IPv4 address its IPv4 form', () => {
    expect(addressBucket('203.0.113.9')).toBe('203.0.113.9');
    expect(addressBucket('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(addressBucket('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(addressBucket('2001:0db8:0001:0002::')).toBe('2001:db8:1:2::/64');
    expect(addressBucket('::1')).toBe('0:0:0:0::/64');
    expect(addressBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(addressBucket('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(addressBucket('::ffff:c000:201')).toBe('192.0.2.1');
    expect(addressBucket('2001:db8:3:4::192.0.2.1')).toBe('2001:db8:3:4::/64');
    expect(addressBucket('not an ip')).toBe('not an ip');
  });
});

describe('the hooks route under a limiter', () => {
  let app: RelayFastify | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const controller: TriggerController = {
    manual: () => Promise.resolve({ status: 202, body: { run_id: 'run_x', status: 'queued' } }),
    webhook: () => Promise.resolve({ status: 202, body: { run_id: 'run_x', status: 'queued' } }),
    inboundEmail: () =>
      Promise.resolve({ status: 200, body: { run_id: 'run_x', status: 'queued' } }),
  };
  function build(limiter: RateLimiter): RelayFastify {
    app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_DEMO_TOKEN: 't'.repeat(43),
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [],
        publicRoutes: [webhookRoutes(controller, { signing: false, limiter })],
      },
    );
    return app;
  }

  it('REQ-260: a lost database in the check answers 503 database_unavailable, not 500', async () => {
    const api = build({ check: () => Promise.reject(new DatabaseFailureError('lost')) });
    const res = await api.inject({
      method: 'POST',
      url: '/hooks/wf_a',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(res.statusCode).toBe(503);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_unavailable');
  });

  it('REQ-260: the address check runs before the body is read, so a refused request is 429 whatever it sends', async () => {
    const api = build({ check: () => Promise.resolve({ allowed: false, retryAfterSeconds: 9 }) });
    for (const [type, payload] of [
      ['application/json', '{not json'],
      ['text/plain', 'hello'],
      ['application/json', JSON.stringify({ pad: 'x'.repeat(2 * 1_048_576) })],
    ] as const) {
      const res = await api.inject({
        method: 'POST',
        url: '/hooks/wf_a',
        headers: { 'content-type': type },
        payload,
      });
      expect(res.statusCode, type).toBe(429);
      expect(res.headers['retry-after']).toBe('9');
    }
  });
});
