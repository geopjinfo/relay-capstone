import { createHash } from 'node:crypto';
import { parseTeamsBotUrl } from '@relay/contract';
import type { ClaimedDelivery, SecretReader, UnitOfWork, WebhookSendRepository } from '@relay/db';
import {
  plainEmailAddress,
  SecretIntegrityError,
  SecretsUnavailableError,
  UpstreamError,
  WorkspaceKeyShreddedError,
  type EmailTransport,
  type SecretCipher,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import { approvalGateOf, notificationText, renderBody } from './notification-format.js';
import type { WebhookAttemptOutcome } from '../observability/metrics.js';
import type { TeamsBotTokens } from './teams-bot-token.js';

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

/** How email channels go out (REQ-463): the worker's own transport, sender and credential. */
export interface WebhookEmail {
  /** Null when RELAY_EMAIL_TRANSPORT is none: every email delivery fails with that reason. */
  readonly transport: EmailTransport | null;
  readonly from: string | null;
  /** RELAY_EMAIL_CHANNEL_CREDENTIAL. Never logged. */
  readonly credential: string | null;
  /** RELAY_EMAIL_ALLOWED_DOMAINS, as send_email applies it; empty allows any. */
  readonly allowedDomains: readonly string[];
  /** One send's budget: the transport's own deadline, kept inside the delivery's lease. */
  readonly timeoutMs: number;
  /** Shutdown: an email cut short is given back, not counted, like an HTTP post. */
  readonly shutdown?: AbortSignal;
}

export interface WebhookSenderRepos {
  readonly webhookSends: WebhookSendRepository;
  readonly secretReads: SecretReader;
}

export interface ApprovalLinks {
  /** The console's origin, without /console. */
  readonly publicUrl: string;
  readonly ttlSeconds: number;
  sign(claims: {
    readonly runId: string;
    readonly nodeId: string;
    readonly stepSeq: number;
    readonly decision: 'approve' | 'reject';
    readonly email: string;
    readonly expiresAt: number;
  }): string;
  /** The pending gate's step_seq and when it opened, or null once decided, closed or never reached. */
  pendingGate(
    workspaceId: string,
    runId: string,
    nodeId: string,
  ): Promise<{ readonly stepSeq: number; readonly openedAt: Date } | null>;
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
  /** RELAY_SLACK_APPROVALS: Slack channels get Approve and Reject buttons on a pending approval. */
  readonly slackApprovals?: boolean;
  /** Relay's Teams bot (REQ-462); without it a teams_bot delivery fails as unavailable. */
  readonly teams?: { readonly tokens: TeamsBotTokens; readonly shutdown?: AbortSignal };
  /** Email channels (REQ-463); without it an email delivery fails as having no transport. */
  readonly email?: WebhookEmail;
  /** RELAY_EMAIL_APPROVALS (REQ-464): an approval email gets signed Approve and Reject links. */
  readonly approvalLinks?: ApprovalLinks;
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
/**
 * An email delivery's idempotency key: the delivery id, how often it was redelivered by hand, and
 * the recipient. A redelivery or a changed address is a new send, so the provider must not answer
 * it from its cache (Resend keeps keys for 24 hours) or refuse it as a reused key.
 */
export function emailKey(d: Pick<ClaimedDelivery, 'id' | 'redeliveries'>, to: string): string {
  const recipient = createHash('sha256').update(to.toLowerCase()).digest('hex').slice(0, 12);
  return `${d.id}.${String(d.redeliveries)}.${recipient}`;
}

/** The opened signing key of a delivery, or why there is none. */
type SigningKey = Buffer | 'unavailable' | 'corrupt' | 'shredded';

export function createWebhookSender(deps: WebhookSenderDeps): WebhookSender {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;

  /** The opened signing key of each claimed delivery, by delivery id; or why there is none. */
  async function keysFor(batch: readonly ClaimedDelivery[]): Promise<Map<string, SigningKey>> {
    const out = new Map<string, SigningKey>();
    const workspaces = [...new Set(batch.map((d) => d.workspaceId))];
    // One shredded workspace must not fail the batch for every other tenant in it (REQ-763).
    const keyOf = async (secretReads: SecretReader, ws: string) => {
      try {
        return await secretReads.key(ws);
      } catch (err) {
        if (err instanceof WorkspaceKeyShreddedError) return 'shredded' as const;
        throw err;
      }
    };
    const wrapped = await deps.uow.transaction(async ({ secretReads }) => ({
      ok: true,
      keys: await Promise.all(
        workspaces.map(async (ws) => [ws, await keyOf(secretReads, ws)] as const),
      ),
    }));
    for (const [ws, stored] of wrapped.keys) {
      const mine = batch.filter((d) => d.workspaceId === ws);
      if (stored === 'shredded') {
        for (const d of mine) out.set(d.id, 'shredded');
        continue;
      }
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

  async function attempt(d: ClaimedDelivery, key: SigningKey | undefined): Promise<Attempt> {
    // An email channel signs nothing, so its secret's state doesn't hold it back (REQ-463).
    if (d.kind === 'email') {
      if (Buffer.isBuffer(key)) key.fill(0);
      return sendEmail(d);
    }
    // The bot authenticates with its own app token, not the endpoint's signature (REQ-462).
    if (d.kind === 'teams_bot') {
      if (Buffer.isBuffer(key)) key.fill(0);
      return sendTeams(d);
    }
    if (key === 'unavailable' || key === undefined) return { kind: 'release' };
    // The org was crypto-shredded; nothing will ever sign this again, so don't keep retrying.
    if (key === 'shredded')
      return { kind: 'failed', status: null, error: 'the workspace key was shredded' };
    if (key === 'corrupt')
      return { kind: 'failed', status: null, error: 'the signing secret does not open; rotate it' };
    // jsonb hands back the same content each time; this string is what is signed and sent.
    const body = renderBody(d.kind, d.payload, { slackApprovals: deps.slackApprovals === true });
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

  /**
   * An email channel's delivery (REQ-463). The key (see emailKey) stays the same across retries,
   * so a retry after a lost answer is deduped where Resend is the transport; over SMTP it becomes
   * the Message-ID. A refusal that a retry can't fix still counts as an attempt, so the endpoint
   * is disabled as failing like any other, and the reason shows on the delivery.
   */
  async function sendEmail(d: ClaimedDelivery): Promise<Attempt> {
    const email = deps.email;
    if (email?.transport == null || email.from === null)
      return {
        kind: 'failed',
        status: null,
        error: 'email_unavailable: set RELAY_EMAIL_TRANSPORT and RELAY_EMAIL_FROM on the worker',
      };
    // Resend can't send without a key; say which setting, not the send_email node's credential.
    if (email.transport.name === 'resend' && email.credential === null)
      return {
        kind: 'failed',
        status: null,
        error: 'email_unavailable: set RELAY_EMAIL_CHANNEL_CREDENTIAL to the Resend api key',
      };
    const to = plainEmailAddress(d.url.startsWith('mailto:') ? d.url.slice(7) : '');
    if (to === null)
      return { kind: 'failed', status: null, error: 'invalid_email: the channel address' };
    const allowed = email.allowedDomains;
    if (allowed.length > 0 && !allowed.includes(to.slice(to.lastIndexOf('@') + 1).toLowerCase()))
      return {
        kind: 'failed',
        status: null,
        error: 'recipient_not_allowed: the domain is not in RELAY_EMAIL_ALLOWED_DOMAINS',
      };
    const text = notificationText(d.payload);
    let links: string;
    try {
      links = await approvalLinkLines(d, to);
    } catch (err) {
      // A failed gate read is retried on the delivery's backoff like any failed send, so a lasting
      // database fault dead-letters the delivery instead of failing the pass forever.
      deps.log.warn(
        { webhook_id: d.endpointId, delivery_id: d.id, err },
        'approval link gate read failed',
      );
      return {
        kind: 'failed',
        status: null,
        error: 'approval_links_unavailable: gate read failed',
      };
    }
    const body = text + links;
    try {
      const receipt = await email.transport.send(
        { from: email.from, to, subject: `Relay: ${text}`.slice(0, 200), text: body },
        {
          idempotencyKey: emailKey(d, to),
          credential: email.credential,
          signal:
            email.shutdown === undefined
              ? AbortSignal.timeout(email.timeoutMs)
              : AbortSignal.any([email.shutdown, AbortSignal.timeout(email.timeoutMs)]),
        },
      );
      return { kind: 'sent', status: receipt.status };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (deps.stopping?.() === true) return { kind: 'release' };
      return { kind: 'failed', status: err.status ?? null, error: `${err.code}: ${err.message}` };
    }
  }

  /**
   * Approve and Reject links for a pending approval's email (REQ-464, D-1497), signed for this
   * channel's address and the gate's exact step. A gate decided before the send gets none: the
   * links would only answer "already decided". The expiry counts from when the gate opened, so
   * every retry of the delivery signs the same tokens and sends the same body under its
   * idempotency key. A first attempt for a gate older than the link lifetime gets none; a retry
   * keeps its expired links, which the verifier refuses, so its body still matches the first.
   */
  async function approvalLinkLines(d: ClaimedDelivery, to: string): Promise<string> {
    const links = deps.approvalLinks;
    const gate = links === undefined ? null : approvalGateOf(d.payload);
    if (links === undefined || gate === null) return '';
    const open = await links.pendingGate(d.workspaceId, gate.runId, gate.nodeId);
    if (open === null) return '';
    const { stepSeq } = open;
    const expiresAt = Math.floor(open.openedAt.getTime() / 1_000) + links.ttlSeconds;
    if (d.attempts === 0 && expiresAt <= Math.floor(now() / 1_000)) return '';
    const url = (decision: 'approve' | 'reject') =>
      `${links.publicUrl}/console/#/approvals/confirm?t=${links.sign({
        ...gate,
        stepSeq,
        decision,
        email: to,
        expiresAt,
      })}`;
    return (
      '\n\nOpen a link, sign in and confirm; opening it alone decides nothing.' +
      `\nApprove: ${url('approve')}\nReject: ${url('reject')}` +
      `\nThe links work only for ${to} and expire ${new Date(expiresAt * 1_000).toISOString()}.`
    );
  }

  /**
   * A teams_bot delivery (REQ-462 part two): the bot's card, posted to the conversation's Bot
   * Connector URL with the bot's app token. The URL is checked against Microsoft's hosts again
   * here, so the token is never sent anywhere else, whatever the row says. A 401 drops the token,
   * so the retry fetches a fresh one.
   */
  async function sendTeams(d: ClaimedDelivery): Promise<Attempt> {
    const teams = deps.teams;
    if (teams === undefined)
      return {
        kind: 'failed',
        status: null,
        error: 'teams_unavailable: set RELAY_TEAMS_APPROVALS and the bot settings on the worker',
      };
    if (parseTeamsBotUrl(d.url) === null)
      return {
        kind: 'failed',
        status: null,
        error: "invalid_request: not a Bot Connector URL on Microsoft's hosts",
      };
    let token: string;
    try {
      token = await teams.tokens.get(deps.teams?.shutdown);
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (deps.stopping?.() === true) return { kind: 'release' };
      return { kind: 'failed', status: null, error: `teams_token: ${err.code}: ${err.message}` };
    }
    try {
      const res = await deps.post({
        url: d.url,
        headers: { authorization: `Bearer ${token}`, 'user-agent': 'Relay-Webhooks/1' },
        body: renderBody('teams_bot', d.payload),
      });
      if (res.status >= 200 && res.status < 300) return { kind: 'sent', status: res.status };
      if (res.status === 401) teams.tokens.drop(token);
      return {
        kind: 'failed',
        status: res.status,
        error: `Bot Connector answered HTTP ${String(res.status)}`,
      };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (deps.stopping?.() === true) return { kind: 'release' };
      return { kind: 'failed', status: null, error: `${err.code}: ${err.message}` };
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
