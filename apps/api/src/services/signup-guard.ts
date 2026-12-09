import type { RateLimitBuckets } from '@relay/platform';
import { isDisposableEmail } from '../lib/disposable-domains.js';
import { addressBucket, networkBucket } from '../lib/rate-limiter.js';

/** D-2054: sign-up attempts an hour from one address, and from one /24 (or /64). */
export interface SignupLimits {
  readonly perAddressHour: number;
  readonly perNetworkHour: number;
}

export const DEFAULT_SIGNUP_LIMITS: SignupLimits = { perAddressHour: 5, perNetworkHour: 20 };

export type SignupRefusal =
  | { readonly ok: false; readonly reason: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly ok: false; readonly reason: 'disposable_email' }
  | { readonly ok: false; readonly reason: 'captcha_failed' }
  /** The captcha service didn't answer and the install fails closed. */
  | { readonly ok: false; readonly reason: 'captcha_unavailable' };

export type SignupVerdict = { readonly ok: true } | SignupRefusal;

export interface SignupGuardDeps {
  readonly buckets: Pick<RateLimitBuckets, 'hit'>;
  readonly disposableDomains: ReadonlySet<string>;
  readonly limits?: SignupLimits;
  /** RELAY_SIGNUP_CAPTCHA on: the Turnstile check; absent, no captcha is asked. */
  readonly captcha?: {
    verify(
      token: string,
      remoteIp: string | null,
    ): Promise<
      { readonly ok: true } | { readonly ok: false; readonly reason: 'invalid' | 'unavailable' }
    >;
    /** Let sign-ups through while Cloudflare is down, rather than turn everyone away. */
    readonly failOpen: boolean;
  };
}

// The repository's sweep keeps sign-up buckets 2 h; a longer window here must raise that too.
const HOUR = 3_600;

/**
 * Sign-up abuse controls (REQ-724, D-2054), cheapest first: the address and network counts, then
 * the disposable-domain list, then the captcha, which costs a call out. Every attempt counts,
 * refused or not, so a script that keeps trying stays refused.
 */
export function createSignupGuard(deps: SignupGuardDeps) {
  const limits = deps.limits ?? DEFAULT_SIGNUP_LIMITS;
  return async function check(input: {
    readonly ip: string;
    readonly email: string;
    readonly captchaToken: string | null;
  }): Promise<SignupVerdict> {
    const [byAddress, byNetwork] = await Promise.all([
      deps.buckets.hit('signup_ip', addressBucket(input.ip), HOUR),
      deps.buckets.hit('signup_net', networkBucket(input.ip), HOUR),
    ]);
    const over = [
      byAddress.hits > limits.perAddressHour ? byAddress.windowLeftSeconds : 0,
      byNetwork.hits > limits.perNetworkHour ? byNetwork.windowLeftSeconds : 0,
    ];
    const wait = Math.max(...over);
    if (wait > 0) return { ok: false, reason: 'rate_limited', retryAfterSeconds: wait };
    if (isDisposableEmail(input.email, deps.disposableDomains))
      return { ok: false, reason: 'disposable_email' };
    if (deps.captcha !== undefined) {
      const verdict = await deps.captcha.verify(input.captchaToken ?? '', input.ip);
      if (!verdict.ok) {
        if (verdict.reason === 'invalid') return { ok: false, reason: 'captcha_failed' };
        if (!deps.captcha.failOpen) return { ok: false, reason: 'captcha_unavailable' };
      }
    }
    return { ok: true };
  };
}

export type SignupGuard = ReturnType<typeof createSignupGuard>;
