import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeRedis,
  createRedisRateLimitBuckets,
  failoverBuckets,
  openRedis,
  redisBucketKey,
  type RedisConnection,
} from '@relay/adapters-redis';
import { createRateLimitRepository } from '@relay/db';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rateLimiterContract } from '../../../../../test/harness/platform-contract.js';
import { startValkey, type Valkey } from '../../../../../test/harness/valkey.js';
import { createRateLimiter } from '../../../src/lib/rate-limiter.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const EXPENSE = 'wf_expense_approval';
const SECRET = 'whsec_expense_774';
const BODY = { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Ticket' };
const LIMITS = {
  RELAY_RATE_WINDOW_SECONDS: '60',
  RELAY_RATE_HOOK_IP: '3',
  RELAY_RATE_HOOK_WORKFLOW: '1000',
  RELAY_RATE_API_KEY: '4',
};

let n = 0;
const nextIp = (): string => `198.51.100.${String((n += 1))}`;

function hook(h: ApiHarness, ip: string) {
  return h.app.inject({
    method: 'POST',
    url: `/hooks/${EXPENSE}`,
    remoteAddress: ip,
    headers: { 'content-type': 'application/json', 'x-relay-secret': SECRET },
    payload: JSON.stringify(BODY),
  });
}

async function postgresBuckets(h: ApiHarness): Promise<number> {
  const row = await h.db
    .selectFrom('rate_limit_buckets')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function fallbacks(h: ApiHarness): Promise<number> {
  const metric = h.metrics.registry.getSingleMetric('relay_adapter_fallbacks_total');
  if (metric === undefined) return 0;
  return (await metric.get()).values.find((v) => v.labels['port'] === 'rate_limit')?.value ?? 0;
}

const docker = (...args: string[]) => execFileSync('docker', args, { stdio: 'ignore' });

describe('rate limits on Redis (RELAY_ADAPTERS=redis)', () => {
  let valkey: Valkey;
  let redis: RedisConnection;
  let h: ApiHarness;
  const lines: string[] = [];

  beforeAll(async () => {
    valkey = await startValkey();
    redis = openRedis({ url: valkey.url, name: 'relay-api-test', onError: () => undefined });
    await vi.waitFor(() => {
      expect(redis.isReady).toBe(true);
    });
    h = await startApi({
      env: { RELAY_PROFILE: 'production', ...LIMITS },
      logger: pino({ level: 'info' }, { write: (line: string) => lines.push(line) }),
      redisRateLimitBuckets: createRedisRateLimitBuckets(redis, { commandTimeoutMs: 200 }),
    });
    await h.seed();
  }, 120_000);

  afterAll(async () => {
    await h.close();
    closeRedis(redis);
    await valkey.stop();
  });

  it('REQ-587: hooks count in Redis and the fourth from one address is refused', async () => {
    const ip = nextIp();
    const before = await postgresBuckets(h);
    for (let i = 0; i < 3; i++) expect((await hook(h, ip)).statusCode).toBe(202);
    const refused = await hook(h, ip);
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(59);
    expect(await redis.get(redisBucketKey('hook_ip', ip))).toBe('4');
    expect(await postgresBuckets(h)).toBe(before);
    expect(await fallbacks(h)).toBe(0);
  });

  it('REQ-587: while Redis hangs, limits count in Postgres, and Redis takes over again when it answers', async () => {
    docker('pause', valkey.container.getId());
    let paused = true;
    try {
      const ip = nextIp();
      const before = await postgresBuckets(h);
      for (let i = 0; i < 3; i++) expect((await hook(h, ip)).statusCode).toBe(202);
      expect((await hook(h, ip)).statusCode).toBe(429);
      expect(await postgresBuckets(h)).toBeGreaterThan(before);
      expect(await fallbacks(h)).toBeGreaterThanOrEqual(1);
      expect(lines.join('\n')).toContain('rate limit check fell back to Postgres');
      docker('unpause', valkey.container.getId());
      paused = false;
    } finally {
      if (paused) docker('unpause', valkey.container.getId());
    }

    const back = nextIp();
    await vi.waitFor(
      async () => {
        expect((await hook(h, back)).statusCode).toBe(202);
        expect(await redis.get(redisBucketKey('hook_ip', back))).not.toBeNull();
      },
      { timeout: 10_000, interval: 300 },
    );
  }, 30_000);

  describe('REQ-587: Redis rate limiter contract', () => {
    rateLimiterContract(() => {
      const id = randomUUID();
      const makeLimiter = () =>
        createRateLimiter({
          repo: failoverBuckets(
            createRedisRateLimitBuckets(redis),
            createRateLimitRepository(h.db),
            {
              onFallback: (err) => {
                throw err;
              },
            },
          ),
          policy: {
            windowSeconds: 60,
            limits: { hook_ip: 2, hook_workflow: 2, api_key: 2, session: 2, org: 2 },
          },
        });
      return {
        id,
        limiter: makeLimiter(),
        replica: makeLimiter(),
        checkAtAge: async (seconds) => {
          await redis.pExpire(redisBucketKey('api_key', id), (60 - seconds) * 1_000);
          return makeLimiter().check('api_key', id);
        },
      };
    });
  });
});
