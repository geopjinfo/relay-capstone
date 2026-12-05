import type { ClaimedDelivery, SecretReader, UnitOfWork, WebhookSendRepository } from '@relay/db';
import {
  SecretIntegrityError,
  SecretsUnavailableError,
  UpstreamError,
  type SecretCipher,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import { renderBody } from './notification-format.js';
import type { WebhookAttemptOutcome } from '../observability/metrics.js';

/**
 * Seconds to wait after each failed attempt: 10 attempts over about 3.1 days (REQ-237, D-340).
 * Each wait is jittered by up to 10% either way, so a receiver that comes back isn't hit by every
 * delivery it missed at once.
 */
export const RETRY_DELAYS_SECONDS = [
  5, 300, 1_800, 7_200, 18_000, 36_000, 50_400, 72_000, 86_400,
] as const;
/** An endpoint whose every attempt has failed for this long is disabled as `failing`. */
export const DISABLE_AFTER_SECONDS = 5 * 24 * 3_600;
/** Deliveries claimed per pass; they are sent in parallel. */
export const WEBHOOK_BATCH = 10;
/** One attempt's HTTP timeout. The lease outlasts it, so a slow receiver isn't sent to twice. */
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_LEASE_SECONDS = 60;
/** When the workspace key can't be opened, the delivery waits this long, with no attempt counted. */
const RELEASE_SECONDS = 60;

export interface WebhookPost {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface WebhookSenderRepos {
  readonly webhookSends: WebhookSendRepository;
  readonly secretReads: SecretReader;
}

export interface WebhookSenderDeps {
  readonly uow: UnitOfWork<WebhookSenderRepos>;
  readonly cipher: SecretCipher;
  /** One POST, through the SSRF guard; resolves with the status, throws UpstreamError when nothing came back. */
  readonly post: (req: WebhookPost) => Promise<{ readonly status: number }>;
  /** Standard Webhooks signing (the clients package's helpers, bound at the composition root). */
  readonly signing: {
    signingKey(secret: string): Buffer | null;
    signedHeaders(
      key: Buffer,
      id: string,
      timestampSeconds: number,
      body: string,
    ): Readonly<Record<string, string>>;
  };
  /** This worker's lease owner id. */
  readonly owner: string;
  readonly log: Logger;
  readonly metrics?: {
    webhookAttempt(outcome: WebhookAttemptOutcome): void;
    webhookEndpointDisabled(): void;
  };
  readonly now?: () => number;
  readonly random?: () => number;
  /** True once shutdown cut the sends short: an aborted send is given back, not counted. */
  readonly stopping?: () => boolean;
}

export interface WebhookSender {
  /** Claims one batch and sends it; the number claimed, so the caller knows to go again at once. */
  pass(): Promise<number>;
  /** One retention step: finished deliveries older than `olderThanSeconds`, at most `limit`. */
  purge(olderThanSeconds: number, limit: number): Promise<number>;
}

type Attempt =
  | { readonly kind: 'sent'; readonly status: number }
  | { readonly kind: 'failed'; readonly status: number | null; readonly error: string }
  | { readonly kind: 'release' };

/**
 * Drains due webhook deliveries (REQ-237, D-340): claim with a lease, sign with the endpoint's
 * secret (Standard Webhooks), POST, record the outcome fenced on the lease. The claim and each
 * outcome are short transactions; nothing is held open across the HTTP call. A secret is opened
 * only in memory, for the one batch, and never logged.
 */
export function createWebhookSender(deps: WebhookSenderDeps): WebhookSender {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  /** The opened signing key of each claimed delivery, by delivery id; or why there is none. */
  async function keysFor(
    batch: readonly ClaimedDelivery[],
  ): Promise<Map<string, Buffer | 'unavailable' | 'corrupt'>> {
    const out = new Map<string, Buffer | 'unavailable' | 'corrupt'>();
    const workspaces = [...new Set(batch.map((d) => d.workspaceId))];
    const wrapped = await deps.uow.transaction(async ({ secretReads }) => ({
      ok: true,
      keys: await Promise.all(
        workspaces.map(async (ws) => [ws, await secretReads.key(ws)] as const),
      ),
    }));
    for (const [ws, stored] of wrapped.keys) {
      const mine = batch.filter((d) => d.workspaceId === ws);
      if (stored === null) {
        for (const d of mine) out.set(d.id, 'corrupt');
        continue;
      }
      let dataKey: Buffer;
      try {
        dataKey = await deps.cipher.unwrap(ws, stored);
      } catch (err) {
        if (!(err instanceof SecretsUnavailableError) && !(err instanceof SecretIntegrityError))
          throw err;
        const why = err instanceof SecretsUnavailableError ? 'unavailable' : 'corrupt';
        for (const d of mine) out.set(d.id, why);
        continue;
      }
      try {
        for (const d of mine) {
          try {
            const secret = deps.cipher.open(
              dataKey,
              { workspaceId: ws, name: `webhook:${d.endpointId}`, version: d.secretVersion },
              d.secretCiphertext,
            );
            out.set(d.id, deps.signing.signingKey(secret) ?? 'corrupt');
          } catch (err) {
            if (!(err instanceof SecretIntegrityError)) throw err;
            out.set(d.id, 'corrupt');
          }
        }
      } finally {
        dataKey.fill(0);
      }
    }
    return out;
  }

  async function attempt(
    d: ClaimedDelivery,
    key: Buffer | 'unavailable' | 'corrupt' | undefined,
  ): Promise<Attempt> {
    if (key === 'unavailable' || key === undefined) return { kind: 'release' };
    if (key === 'corrupt')
      return { kind: 'failed', status: null, error: 'the signing secret does not open; rotate it' };
    // jsonb hands back the same content each time; this string is what is signed and sent.
    const body = renderBody(d.kind, d.payload);
    try {
      const res = await deps.post({
        url: d.url,
        headers: {
          ...deps.signing.signedHeaders(key, d.id, now() / 1_000, body),
          'user-agent': 'Relay-Webhooks/1',
        },
        body,
      });
      if (res.status >= 200 && res.status < 300) return { kind: 'sent', status: res.status };
      return {
        kind: 'failed',
        status: res.status,
        error: `receiver answered HTTP ${String(res.status)}`,
      };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (deps.stopping?.() === true) return { kind: 'release' };
      return { kind: 'failed', status: null, error: `${err.code}: ${err.message}` };
    } finally {
      key.fill(0);
    }
  }

  function retryAt(attemptsBefore: number): Date | null {
    const base = RETRY_DELAYS_SECONDS[attemptsBefore];
    if (base === undefined) return null;
    const jittered = base * (0.9 + random() * 0.2);
    return new Date(now() + Math.round(jittered * 1_000));
  }

  async function record(d: ClaimedDelivery, a: Attempt): Promise<void> {
    const log = deps.log.child({ webhook_id: d.endpointId, delivery_id: d.id });
    await deps.uow.transaction(async ({ webhookSends }) => {
      if (a.kind === 'release') {
        await webhookSends.release(d.id, deps.owner, new Date(now() + RELEASE_SECONDS * 1_000));
        deps.metrics?.webhookAttempt('released');
        return { ok: true };
      }
      if (a.kind === 'sent') {
        if (await webhookSends.succeeded(d.id, deps.owner, a.status))
          deps.metrics?.webhookAttempt('succeeded');
        else log.warn({}, 'webhook delivered, but another worker took the lease meanwhile');
        return { ok: true };
      }
      const next = retryAt(d.attempts);
      const out = await webhookSends.failed(d.id, deps.owner, {
        status: a.status,
        error: a.error,
        retryAt: next,
        disableAfterSeconds: DISABLE_AFTER_SECONDS,
      });
      if (out.leaseLost) {
        log.warn({}, 'webhook attempt failed after another worker took the lease');
        return { ok: true };
      }
      deps.metrics?.webhookAttempt(next === null ? 'dead' : 'retrying');
      log.info(
        { status: a.status, attempts: d.attempts + 1, gave_up: next === null },
        'webhook attempt failed',
      );
      if (out.endpointDisabled) {
        deps.metrics?.webhookEndpointDisabled();
        log.warn({}, 'webhook endpoint disabled: every attempt failed for the whole window');
      }
      return { ok: true };
    });
  }

  return {
    async pass() {
      const { batch } = await deps.uow.transaction(async ({ webhookSends }) => ({
        ok: true,
        batch: await webhookSends.claim(deps.owner, WEBHOOK_LEASE_SECONDS, WEBHOOK_BATCH),
      }));
      if (batch.length === 0) return 0;
      const keys = await keysFor(batch);
      const released = batch.filter((d) => {
        const k = keys.get(d.id);
        return k === undefined || k === 'unavailable';
      }).length;
      // One line a pass, however many deliveries wait on the key.
      if (released > 0)
        deps.log.warn({ released }, "webhooks not sent: the workspace key can't be opened now");
      await Promise.all(
        batch.map(async (d) => {
          await record(d, await attempt(d, keys.get(d.id)));
        }),
      );
      return batch.length;
    },
    async purge(olderThanSeconds, limit) {
      const { n } = await deps.uow.transaction(async ({ webhookSends }) => ({
        ok: true,
        n: await webhookSends.purge(olderThanSeconds, limit),
      }));
      return n;
    },
  };
}
