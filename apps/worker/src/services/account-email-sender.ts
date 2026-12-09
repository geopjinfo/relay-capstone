import type { ClaimedOutboxEmail, EmailOutboxRepository } from '@relay/db';
import { UpstreamError, type EmailTransport } from '@relay/engine';
import type { Logger } from '../observability/logger.js';

/** Waits after each failed attempt: 7 attempts over about 2.5 hours, inside a reset link's hour plus margin. */
export const ACCOUNT_EMAIL_RETRY_SECONDS = [10, 60, 300, 900, 1_800, 5_400] as const;
export const ACCOUNT_EMAIL_BATCH = 10;

// The error's name and pg code only; a message can quote an address or a body.
const errName = (err: unknown): string =>
  err instanceof Error
    ? `${err.name}${'code' in err && typeof err.code === 'string' ? ` ${err.code}` : ''}`
    : typeof err;
export const ACCOUNT_EMAIL_LEASE_SECONDS = 60;
/** Settled rows are kept a week for support questions ("did my email go?"), then deleted. */
export const ACCOUNT_EMAIL_RETENTION_SECONDS = 7 * 86_400;

export interface AccountEmailSenderDeps {
  readonly outbox: Pick<
    EmailOutboxRepository,
    'claim' | 'markSent' | 'retryLater' | 'markFailed' | 'release' | 'purgeSettled'
  >;
  /** Null when RELAY_EMAIL_TRANSPORT is none: nothing is claimed, so rows wait for a transport. */
  readonly transport: EmailTransport | null;
  /** RELAY_EMAIL_FROM. */
  readonly from: string | null;
  /** RELAY_EMAIL_CHANNEL_CREDENTIAL: the same install credential email channels use. Never logged. */
  readonly credential: string | null;
  readonly timeoutMs: number;
  readonly owner: string;
  readonly log: Logger;
  /** Shutdown: a send cut short is given back with no attempt counted. */
  readonly shutdown?: AbortSignal;
}

export interface AccountEmailSender {
  pass(): Promise<number>;
  purge(olderThanSeconds: number, limit: number): Promise<number>;
}

/**
 * Drains the account email outbox (REQ-728, D-2052) through the transport send_email steps and
 * email channels use. The outbox id is the idempotency key, so a send retried after a crash or a
 * lost answer is the provider's replay, not a second email (Resend; SMTP's Message-ID only lets
 * the receiver drop it).
 */
export function createAccountEmailSender(deps: AccountEmailSenderDeps): AccountEmailSender {
  const { transport, from } = deps;

  async function sendOne(email: ClaimedOutboxEmail): Promise<void> {
    if (transport === null || from === null) return;
    const log = deps.log.child({ email_id: email.id, template: email.template });
    const signal =
      deps.shutdown === undefined
        ? AbortSignal.timeout(deps.timeoutMs)
        : AbortSignal.any([AbortSignal.timeout(deps.timeoutMs), deps.shutdown]);
    let messageId: string;
    let replayed: boolean;
    try {
      const receipt = await transport.send(
        {
          from,
          to: email.to,
          subject: email.subject,
          text: email.text,
          ...(email.html === null ? {} : { html: email.html }),
        },
        { idempotencyKey: email.id, credential: deps.credential, signal },
      );
      ({ messageId, replayed } = receipt);
    } catch (err) {
      await settleFailure(email, err, log);
      return;
    }
    // Outside the send's catch: the email went, so a settle that fails must not record it as
    // failed. The lease lapses and the next send is the provider's replay of this one.
    try {
      if (!(await deps.outbox.markSent(email.id, deps.owner, messageId)))
        log.warn('account email sent after its lease passed to another worker');
      else log.info({ attempt: email.attempt, replayed }, 'account email sent');
    } catch (err) {
      log.error({ err_name: errName(err) }, 'account email sent but not recorded; it will replay');
    }
  }

  async function settleFailure(email: ClaimedOutboxEmail, err: unknown, log: Logger) {
    if (deps.shutdown?.aborted === true) {
      await deps.outbox.release(email.id, deps.owner);
      return;
    }
    const transient = err instanceof UpstreamError && err.class === 'transient';
    // Only the code and class: a transport message could quote the address or the body.
    const reason = err instanceof UpstreamError ? `${err.code} (${err.class})` : 'send_failed';
    const wait = ACCOUNT_EMAIL_RETRY_SECONDS[email.attempt - 1];
    if (transient && wait !== undefined) {
      await deps.outbox.retryLater(email.id, deps.owner, wait, reason);
      log.warn({ attempt: email.attempt, reason, retry_in_s: wait }, 'account email will retry');
    } else {
      await deps.outbox.markFailed(email.id, deps.owner, reason);
      log.error({ attempt: email.attempt, reason, err_name: errName(err) }, 'account email failed');
    }
  }

  return {
    async pass() {
      if (transport === null || from === null) return 0;
      const claimed = await deps.outbox.claim(
        deps.owner,
        ACCOUNT_EMAIL_BATCH,
        ACCOUNT_EMAIL_LEASE_SECONDS,
      );
      // allSettled, so a settle that throws can't end the pass while other sends are still out;
      // shutdown waits on the pass. A row whose settle threw waits out its lease.
      const results = await Promise.allSettled(claimed.map(sendOne));
      for (const r of results)
        if (r.status === 'rejected')
          deps.log.error({ err_name: errName(r.reason) }, 'account email settle failed');
      return claimed.length;
    },
    purge: (olderThanSeconds, limit) => deps.outbox.purgeSettled(olderThanSeconds, limit),
  };
}
