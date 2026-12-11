import { randomUUID } from 'node:crypto';
import { UpstreamError } from '@relay/engine';
import { z } from 'zod';
import { exchange } from '../http/exchange.js';

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** Cloudflare's own cap on a widget token. */
const TOKEN_MAX = 2_048;

export interface TurnstileConfig {
  /** RELAY_TURNSTILE_SECRET. Never logged. */
  readonly secret: string;
  readonly timeoutMs: number;
  /** Aborts every check this verifier makes (shutdown, an abandoned request); required so none is uncancellable. */
  readonly signal: AbortSignal;
  /** For tests and proxies; Cloudflare's siteverify otherwise. */
  readonly url?: string;
  /** The hostname the widget must have been served on, when set. */
  readonly hostname?: string;
}

export type TurnstileVerdict =
  | { readonly ok: true }
  /** `unavailable`: Cloudflare didn't answer usably, so the caller picks fail open or closed. */
  | {
      readonly ok: false;
      readonly reason: 'invalid' | 'unavailable';
      readonly codes: readonly string[];
    };

const Answer = z.object({
  success: z.boolean(),
  'error-codes': z.array(z.string()).default([]),
  hostname: z.string().optional(),
});

/**
 * Cloudflare Turnstile's server check (REQ-724, D-2054) over plain HTTPS, no SDK. The idempotency
 * key lets the one retry after a lost answer be judged as the same check rather than a reused
 * token. Every call has a timeout.
 */
export function createTurnstileVerifier(config: TurnstileConfig) {
  const url = config.url ?? TURNSTILE_VERIFY_URL;
  const once = async (form: Record<string, string>) =>
    exchange(
      { method: 'POST', url, headers: {}, form },
      {
        timeoutMs: config.timeoutMs,
        maxResponseBytes: 16_384,
        signal: config.signal,
      },
    );

  return async function verify(token: string, remoteIp: string | null): Promise<TurnstileVerdict> {
    if (token === '' || token.length > TOKEN_MAX)
      return { ok: false, reason: 'invalid', codes: ['invalid-input-response'] };
    const form: Record<string, string> = {
      secret: config.secret,
      response: token,
      idempotency_key: randomUUID(),
      ...(remoteIp === null ? {} : { remoteip: remoteIp }),
    };
    // Only a transient failure is retried or read as Cloudflare being down; anything else (a
    // bad timeout, a refused destination) is our bug and throws, so fail-open can't hide it.
    const transient = (err: unknown) => err instanceof UpstreamError && err.class === 'transient';
    const stopped = () => config.signal.aborted;
    let res;
    try {
      res = await once(form);
    } catch (first) {
      // An aborted check is neither an outage nor worth a retry; fail-open must not wave it through.
      if (!transient(first) || stopped()) throw first;
      try {
        res = await once(form);
      } catch (second) {
        if (!transient(second) || stopped()) throw second;
        return { ok: false, reason: 'unavailable', codes: ['unreachable'] };
      }
    }
    const answer = Answer.safeParse(res.body);
    if (res.status >= 500 || (res.status === 200 && !answer.success))
      return { ok: false, reason: 'unavailable', codes: [`http_${String(res.status)}`] };
    // A 4xx (throttled or refused) never counts as an outage, so fail-open can't wave it through.
    if (res.status !== 200 || !answer.success)
      return { ok: false, reason: 'invalid', codes: [`http_${String(res.status)}`] };
    const codes = answer.data['error-codes'];
    // A secret we hold wrongly is our fault, not the visitor's.
    if (codes.some((c) => c.endsWith('-input-secret') || c === 'internal-error'))
      return { ok: false, reason: 'unavailable', codes };
    if (!answer.data.success) return { ok: false, reason: 'invalid', codes };
    if (config.hostname !== undefined && answer.data.hostname !== config.hostname)
      return { ok: false, reason: 'invalid', codes: ['hostname-mismatch'] };
    return { ok: true };
  };
}

export type TurnstileVerifier = ReturnType<typeof createTurnstileVerifier>;
