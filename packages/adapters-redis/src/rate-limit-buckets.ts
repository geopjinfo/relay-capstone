import { createHash } from 'node:crypto';
import type { BucketScope, RateHit, RateLimitBuckets } from '@relay/platform';
import type { RedisConnection } from './connection.js';

export const DEFAULT_KEY_PREFIX = 'relay:rl:';
export const DEFAULT_COMMAND_TIMEOUT_MS = 250;

// One script, so the count and the window's start can't race between replicas. A key left
// without a TTL (restored from a dump, say) gets one here instead of counting forever.
const HIT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if hits == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}
`;

export interface RedisRateLimitOptions {
  readonly keyPrefix?: string;
  /** A slow Redis costs the request this long at most before the caller falls back. */
  readonly commandTimeoutMs?: number;
}

/** Hashed like the Postgres bucket, so client addresses and key ids never sit in Redis. */
export function redisBucketKey(
  scope: BucketScope,
  id: string,
  prefix = DEFAULT_KEY_PREFIX,
): string {
  return `${prefix}${createHash('sha256').update(`${scope}:${id}`, 'utf8').digest('hex')}`;
}

/**
 * REQ-587: the REQ-260 fixed window on Redis. The window starts at a bucket's first hit and the
 * key expires with it, so the first hit after expiry starts a new window and nothing needs a sweep.
 */
export function createRedisRateLimitBuckets(
  client: RedisConnection,
  opts: RedisRateLimitOptions = {},
): RateLimitBuckets {
  const prefix = opts.keyPrefix ?? DEFAULT_KEY_PREFIX;
  const timed = client.withCommandOptions({
    timeout: opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    rejectInFlight: true,
  });
  return {
    async hit(scope, id, windowSeconds): Promise<RateHit> {
      const reply = await timed.eval(HIT, {
        keys: [redisBucketKey(scope, id, prefix)],
        arguments: [String(windowSeconds * 1_000)],
      });
      const [hits, ttlMs] = parseHit(reply);
      return { hits, windowLeftSeconds: Math.max(1, Math.ceil(ttlMs / 1_000)) };
    },
    // Expiry already removed idle buckets.
    sweep: () => Promise.resolve(0),
  };
}

function parseHit(reply: unknown): [number, number] {
  if (
    Array.isArray(reply) &&
    reply.length === 2 &&
    typeof reply[0] === 'number' &&
    typeof reply[1] === 'number'
  ) {
    return [reply[0], reply[1]];
  }
  throw new Error('rate limit script returned an unexpected reply');
}
