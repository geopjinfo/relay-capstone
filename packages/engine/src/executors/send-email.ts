import { DomainError } from '../errors.js';
import { isJsonObject } from '../json-object.js';
import type { PlannedStep } from '../planner/plan-next-step.js';
import type { EmailAttachment, EmailTransport } from '../ports/email-transport.js';
import { UpstreamError, type SideEffectClient } from '../ports/side-effect-client.js';
import type { StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { sendFailure } from './http-call.js';
import {
  SEND_EMAIL_ATTACHMENT_BYTES_MAX,
  SEND_EMAIL_ATTACHMENTS_MAX,
  SEND_EMAIL_HTML_MAX,
  filenameProblem,
  isFetchableUrl,
} from './send-email-params.js';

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
  /**
   * Fetches attachments (REQ-463): the worker's outbound client with its SSRF guard and timeout,
   * built with SEND_EMAIL_ATTACHMENT_BYTES_MAX as its cap. Without one, a step with attachments
   * fails with email_unavailable.
   */
  readonly attachmentClient?: SideEffectClient;
}

const fail = (
  code: 'invalid_email' | 'recipient_not_allowed' | 'email_unavailable' | 'invalid_attachment',
  message: string,
) => ({ kind: 'failed', class: 'permanent', error: { code, message } }) as const;

/** One plain address, trimmed, or null (REQ-626; email channels use it too, REQ-463). */
export function plainEmailAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return value.length <= ADDRESS_MAX && ADDRESS.test(value) ? value : null;
}

type Fetched =
  | { readonly ok: true; readonly files: readonly EmailAttachment[] }
  | { readonly ok: false; readonly result: Extract<StepResult, { kind: 'failed' }> };

/**
 * Fetches every file before anything is sent, so a failed fetch never leaves half an email. A
 * fetch failure keeps its class (a timeout retries with the same key) and names the file.
 */
async function fetchAttachments(
  raw: Readonly<Record<string, unknown>>,
  client: SideEffectClient,
  signal: AbortSignal,
): Promise<Fetched> {
  const files: EmailAttachment[] = [];
  let total = 0;
  for (const [filename, url] of Object.entries(raw)) {
    const bad = filenameProblem(filename);
    if (bad !== null) return { ok: false, result: fail('invalid_attachment', bad) };
    if (typeof url !== 'string' || !isFetchableUrl(url)) {
      return {
        ok: false,
        result: fail('invalid_attachment', `attachment ${filename} has no http or https URL`),
      };
    }
    const left = SEND_EMAIL_ATTACHMENT_BYTES_MAX - total;
    let body: unknown;
    try {
      // No key and no credential: a fetch is a read, and the file's host is the run's choice.
      ({ body } = await client.send(
        { method: 'GET', url, headers: {}, binary: true, maxResponseBytes: Math.max(left, 1) },
        signal,
      ));
    } catch (err) {
      if (err instanceof UpstreamError && err.code === 'response_too_large') {
        return {
          ok: false,
          result: fail(
            'invalid_attachment',
            `attachment ${filename} takes the files over ${String(SEND_EMAIL_ATTACHMENT_BYTES_MAX)} bytes in all`,
          ),
        };
      }
      // Code, class and status only: the file host's body could be the file itself, or a large
      // page, and no attempt record either, so it never reads as the email provider's answer.
      const { error, class: errorClass } = sendFailure(err);
      return {
        ok: false,
        result: {
          kind: 'failed',
          class: errorClass,
          error: {
            code: error.code,
            message: `attachment ${filename}: ${error.message}`,
            ...(error.status === undefined ? {} : { status: error.status }),
          },
        },
      };
    }
    if (!(body instanceof Uint8Array)) {
      return {
        ok: false,
        result: fail('invalid_attachment', `attachment ${filename} came back with no file`),
      };
    }
    total += body.byteLength;
    if (total > SEND_EMAIL_ATTACHMENT_BYTES_MAX) {
      return {
        ok: false,
        result: fail(
          'invalid_attachment',
          `attachment ${filename} takes the files over ${String(SEND_EMAIL_ATTACHMENT_BYTES_MAX)} bytes in all`,
        ),
      };
    }
    files.push({ filename, content: body });
  }
  return { ok: true, files };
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
      const htmlRaw = step.input['html'];
      if (htmlRaw !== undefined && typeof htmlRaw !== 'string') {
        return fail('invalid_email', 'html must be text');
      }
      const html = htmlRaw;
      if (html !== undefined && html.length > SEND_EMAIL_HTML_MAX) {
        return fail('invalid_email', `html is over ${String(SEND_EMAIL_HTML_MAX)} characters`);
      }
      const attachmentsRaw = step.input['attachments'];
      let files: readonly EmailAttachment[] | undefined;
      // An empty object is no attachments, as publish and the feature check read it.
      if (
        attachmentsRaw !== undefined &&
        !(isJsonObject(attachmentsRaw) && Object.keys(attachmentsRaw).length === 0)
      ) {
        if (!isJsonObject(attachmentsRaw)) {
          return fail('invalid_attachment', 'attachments maps file names to URLs');
        }
        if (Object.keys(attachmentsRaw).length > SEND_EMAIL_ATTACHMENTS_MAX) {
          return fail(
            'invalid_attachment',
            `attachments takes at most ${String(SEND_EMAIL_ATTACHMENTS_MAX)} files`,
          );
        }
        if (deps.attachmentClient === undefined) {
          return fail('email_unavailable', 'this worker can’t fetch attachments');
        }
        const fetched = await fetchAttachments(attachmentsRaw, deps.attachmentClient, ctx.signal);
        if (!fetched.ok) return fetched.result;
        files = fetched.files;
      }
      const credential = step.input['credential'];
      let receipt;
      try {
        receipt = await deps.transport.send(
          {
            from: deps.from,
            to,
            subject,
            text,
            ...(html === undefined ? {} : { html }),
            ...(files === undefined ? {} : { attachments: files }),
            ...(replyTo === undefined ? {} : { replyTo }),
          },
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
        output: {
          delivered: true,
          message_id: receipt.messageId,
          transport: deps.transport.name,
          // Names and sizes only: the files themselves are never stored (REQ-463).
          ...(files === undefined
            ? {}
            : {
                attachments: files.map((f) => ({
                  filename: f.filename,
                  bytes: f.content.byteLength,
                })),
              }),
        },
        next: nextOf(step),
        attempts: [{ kind: 'http_call', status: receipt.status, replayed: receipt.replayed }],
      };
    },
  };
}
