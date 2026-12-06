import { DomainError } from '../errors.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { EmailTransport } from '../ports/email-transport.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailure } from './http-call.js';

/** The longest address SMTP carries (RFC 5321 path limit). */
const ADDRESS_MAX = 254;
/** Longest subject kept; the rest is cut, since a subject is a single header line. */
const SUBJECT_MAX = 998;
/** Longest body sent, in characters. */
export const SEND_EMAIL_TEXT_MAX = 100_000;

// One plain address: no display name, no list, no whitespace or control characters, so a
// rendered template can't add a second recipient or a header (REQ-626).
const ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export interface SendEmailDeps {
  /** The worker's transport; null when RELAY_EMAIL_TRANSPORT is none, so every step fails. */
  readonly transport: EmailTransport | null;
  /** RELAY_EMAIL_FROM: the only sender a step can use. */
  readonly from: string | null;
  /** RELAY_EMAIL_ALLOWED_DOMAINS: when non-empty, the only recipient domains (exact match). */
  readonly allowedDomains?: readonly string[];
}

const fail = (
  code: 'invalid_email' | 'recipient_not_allowed' | 'email_unavailable',
  message: string,
) => ({ kind: 'failed', class: 'permanent', error: { code, message } }) as const;

/** One plain address, trimmed, or null (REQ-626; email channels use it too, REQ-463). */
export function plainEmailAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return value.length <= ADDRESS_MAX && ADDRESS.test(value) ? value : null;
}

/**
 * Sends one email through the worker's transport (REQ-626). A side effect: the step's key goes
 * to the provider as its idempotency key, so a retry after a lost answer doesn't send twice
 * where the provider supports it. The sender and the transport are the worker's config, so a run
 * picks only the recipient, the subject and the text.
 */
export function sendEmailExecutor(deps: SendEmailDeps): NodeExecutor {
  const allowed = new Set((deps.allowedDomains ?? []).map((d) => d.toLowerCase()));
  return {
    type: 'send_email',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      if (step.idempotencyKey === null) {
        throw new DomainError(
          'unreachable',
          `send_email step ${String(step.stepSeq)} has no idempotency key`,
        );
      }
      if (deps.transport === null || deps.from === null) {
        return fail(
          'email_unavailable',
          'this worker has no email transport: set RELAY_EMAIL_TRANSPORT and RELAY_EMAIL_FROM',
        );
      }
      const to = plainEmailAddress(step.input['to']);
      if (to === null) return fail('invalid_email', 'to must be one email address');
      const domain = to.slice(to.lastIndexOf('@') + 1).toLowerCase();
      if (allowed.size > 0 && !allowed.has(domain)) {
        return fail('recipient_not_allowed', `${domain} is not in RELAY_EMAIL_ALLOWED_DOMAINS`);
      }
      const replyRaw = step.input['reply_to'];
      const replyTo = replyRaw === undefined ? undefined : plainEmailAddress(replyRaw);
      if (replyTo === null) return fail('invalid_email', 'reply_to must be one email address');
      const subject = String(step.input['subject'])
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SUBJECT_MAX);
      if (subject === '') return fail('invalid_email', 'subject is empty');
      const text = String(step.input['text']);
      if (text.length > SEND_EMAIL_TEXT_MAX) {
        return fail('invalid_email', `text is over ${String(SEND_EMAIL_TEXT_MAX)} characters`);
      }
      const credential = step.input['credential'];
      let receipt;
      try {
        receipt = await deps.transport.send(
          { from: deps.from, to, subject, text, ...(replyTo === undefined ? {} : { replyTo }) },
          {
            idempotencyKey: step.idempotencyKey,
            credential: typeof credential === 'string' ? credential : null,
            signal: ctx.signal,
          },
        );
      } catch (err) {
        return sendFailure(err);
      }
      return {
        kind: 'succeeded',
        output: { delivered: true, message_id: receipt.messageId, transport: deps.transport.name },
        next: nextOf(step),
        attempts: [{ kind: 'http_call', status: receipt.status, replayed: receipt.replayed }],
      };
    },
  };
}
