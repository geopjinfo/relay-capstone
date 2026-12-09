import type { BucketScope, RateHit } from '@relay/platform';
import { describe, expect, it } from 'vitest';
import { isDisposableEmail, loadDisposableDomains } from '../../../src/lib/disposable-domains.js';
import { networkBucket } from '../../../src/lib/rate-limiter.js';
import { createSignupGuard } from '../../../src/services/signup-guard.js';

function fakeBuckets() {
  const counts = new Map<string, number>();
  const hits: string[] = [];
  return {
    hits,
    buckets: {
      hit: (scope: BucketScope, id: string, windowSeconds: number): Promise<RateHit> => {
        const key = `${scope}:${id}`;
        hits.push(`${key}/${String(windowSeconds)}`);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return Promise.resolve({ hits: counts.get(key) ?? 0, windowLeftSeconds: 1_200 });
      },
    },
  };
}

const domains = new Set(['mailinator.com', 'trash.example']);
const attempt = (ip: string, email = 'ann@example.com') => ({ ip, email, captchaToken: 'tok' });

describe('sign-up guard', () => {
  it('REQ-724: networks are the /24 for IPv4 and the /48 for IPv6', () => {
    expect(networkBucket('203.0.113.77')).toBe('203.0.113.0/24');
    expect(networkBucket('::ffff:203.0.113.9')).toBe('203.0.113.0/24');
    expect(networkBucket('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1::/48');
    // Rotating /64s inside one /48 stays in one network bucket.
    expect(networkBucket('2001:db8:1:ffff::9')).toBe(networkBucket('2001:db8:1:2::1'));
  });

  it('REQ-724: attempts are limited per address and per network over an hour', async () => {
    const { buckets, hits } = fakeBuckets();
    const check = createSignupGuard({
      buckets,
      disposableDomains: domains,
      limits: { perAddressHour: 2, perNetworkHour: 3 },
    });
    expect(await check(attempt('198.51.100.1'))).toEqual({ ok: true });
    expect(await check(attempt('198.51.100.1'))).toEqual({ ok: true });
    expect(await check(attempt('198.51.100.1'))).toEqual({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 1_200,
    });
    // A neighbour in the same /24 hits the network cap.
    expect(await check(attempt('198.51.100.2'))).toMatchObject({ reason: 'rate_limited' });
    expect(await check(attempt('192.0.2.1'))).toEqual({ ok: true });
    expect(hits[0]).toBe('signup_ip:198.51.100.1/3600');
    expect(hits[1]).toBe('signup_net:198.51.100.0/24/3600');
  });

  it('REQ-724: a disposable domain or any subdomain of one is refused', async () => {
    const check = createSignupGuard({ buckets: fakeBuckets().buckets, disposableDomains: domains });
    for (const email of ['a@mailinator.com', 'a@x.Mailinator.COM', 'a@trash.example.'])
      expect(await check(attempt('192.0.2.5', email))).toEqual({
        ok: false,
        reason: 'disposable_email',
      });
    expect(isDisposableEmail('a@notmailinator.com', domains)).toBe(false);
    expect(isDisposableEmail('a@com', new Set(['com']))).toBe(false);
  });

  it('REQ-724: the shipped list loads and catches well-known throwaway services', () => {
    const shipped = loadDisposableDomains();
    expect(shipped.size).toBeGreaterThan(1_000);
    expect(isDisposableEmail('x@mailinator.com', shipped)).toBe(true);
    expect(isDisposableEmail('x@gmail.com', shipped)).toBe(false);
    expect(isDisposableEmail('x@outlook.com', shipped)).toBe(false);
  });

  it('REQ-724: a failed captcha refuses; an unreachable one fails closed unless told to fail open', async () => {
    const answer = (v: { ok: true } | { ok: false; reason: 'invalid' | 'unavailable' }) => ({
      verify: () => Promise.resolve(v),
    });
    const guard = (
      v: { ok: true } | { ok: false; reason: 'invalid' | 'unavailable' },
      failOpen: boolean,
    ) =>
      createSignupGuard({
        buckets: fakeBuckets().buckets,
        disposableDomains: domains,
        captcha: { ...answer(v), failOpen },
      });
    expect(await guard({ ok: true }, false)(attempt('192.0.2.9'))).toEqual({ ok: true });
    expect(await guard({ ok: false, reason: 'invalid' }, true)(attempt('192.0.2.9'))).toEqual({
      ok: false,
      reason: 'captcha_failed',
    });
    expect(await guard({ ok: false, reason: 'unavailable' }, false)(attempt('192.0.2.9'))).toEqual({
      ok: false,
      reason: 'captcha_unavailable',
    });
    expect(await guard({ ok: false, reason: 'unavailable' }, true)(attempt('192.0.2.9'))).toEqual({
      ok: true,
    });
  });

  it('REQ-724: a rate-limited or disposable attempt never spends a captcha call', async () => {
    let calls = 0;
    const check = createSignupGuard({
      buckets: fakeBuckets().buckets,
      disposableDomains: domains,
      limits: { perAddressHour: 0, perNetworkHour: 10 },
      captcha: {
        verify: () => {
          calls += 1;
          return Promise.resolve({ ok: true });
        },
        failOpen: false,
      },
    });
    await check(attempt('192.0.2.10'));
    expect(calls).toBe(0);
  });
});
