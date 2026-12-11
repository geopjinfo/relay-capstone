import { domainToASCII } from 'node:url';
import { createTransport } from 'nodemailer';
import {
  UpstreamError,
  type EmailMessage,
  type EmailReceipt,
  type EmailSendOptions,
  type EmailTransport,
} from '@relay/engine';

/** What the transport hands a mailer: one connection's settings, auth included. */
export interface SmtpConnection {
  readonly host: string;
  readonly port: number;
  /** smtps: TLS from the first byte. */
  readonly secure: boolean;
  /** smtp: refuse to send unless the server upgrades with STARTTLS. */
  readonly requireTLS: boolean;
  readonly auth?: { readonly user: string; readonly pass: string };
  readonly connectionTimeout: number;
  readonly greetingTimeout: number;
  readonly socketTimeout: number;
}

export interface SmtpMail {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  /** Bytes the worker already fetched; nodemailer infers each type from the name (REQ-463). */
  readonly attachments?: { readonly filename: string; readonly content: Buffer }[];
  readonly replyTo?: string;
  readonly messageId: string;
  /** Nothing in a message may read a file or fetch a URL: attachments arrive as bytes. */
  readonly disableFileAccess: true;
  readonly disableUrlAccess: true;
  /** nodemailer drops the connection and rejects with EABORT when this fires, mid-send too. */
  readonly signal: AbortSignal;
}

export interface SmtpMailer {
  sendMail(mail: SmtpMail): Promise<{ readonly messageId: string; readonly response?: string }>;
  close(): void;
}

export interface SmtpTransportConfig {
  /** RELAY_SMTP_URL: smtp://[user@]host[:port] or smtps://…; never a password. */
  readonly url: string;
  /** RELAY_SMTP_REQUIRE_TLS: with smtp://, fail unless STARTTLS succeeds. */
  readonly requireTls: boolean;
  /** Each wait (connect, greeting, idle socket) gives up after this long. */
  readonly timeoutMs: number;
  /** Builds the mailer for one send; nodemailer's SMTP transport unless a test swaps it. */
  readonly connect?: (connection: SmtpConnection) => SmtpMailer;
}

/**
 * A send's whole budget, against a server that answers each wait just in time: the idle timeouts
 * alone never end a session that trickles bytes. Connect, greeting and the session each get one.
 */
const DEADLINE_TIMEOUTS = 3;

// Codes nodemailer gives an error that never reached an SMTP reply: the connection, DNS, TLS
// or a timeout. Worth another try; anything else without a reply is the message or the config.
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'ECONNECTION',
  'ESOCKET',
  'ETIMEDOUT',
  'EDNS',
  'ETLS',
  'EPROXY',
]);

// Node's own codes for a certificate the worker won't trust. nodemailer reports a failed
// handshake as ESOCKET (or ETLS) and keeps the original code in `originalCode`.
const CERTIFICATE_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_SIGNATURE_FAILURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'INVALID_CA',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_CHAIN_TOO_LONG',
  'PATH_LENGTH_EXCEEDED',
  'INVALID_PURPOSE',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
]);

// Unlike isJsonObject this accepts arrays, as it did before; it only reads fields off an error.
const isErrorLike = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/**
 * Server text for a step's error: no control characters, at most 200 chars. nodemailer allows a
 * reply of up to 1 MB and appends it to its own messages, so every branch goes through this.
 */
function bounded(v: string): string {
  // eslint-disable-next-line no-control-regex
  const controls = /[\u0000-\u001f\u007f]+/g;
  return v.replace(controls, ' ').trim().slice(0, 200);
}

/** The command and the server's reply line, for a step's error. */
function replyText(err: unknown): string {
  if (!isErrorLike(err)) return '';
  const command = typeof err['command'] === 'string' ? err['command'] : '';
  const response = typeof err['response'] === 'string' ? err['response'] : '';
  const text = bounded([bounded(command), bounded(response)].filter((v) => v !== '').join(': '));
  return text === '' ? '' : ` (${text})`;
}

/** An SMTP failure as the engine's error: 4xx and connection loss transient, 5xx permanent. */
export function smtpFailure(err: unknown): UpstreamError {
  const code = isErrorLike(err) && typeof err['code'] === 'string' ? err['code'] : undefined;
  const reply =
    isErrorLike(err) && typeof err['responseCode'] === 'number' ? err['responseCode'] : undefined;
  const message = bounded(err instanceof Error ? err.message : String(err));
  if (reply !== undefined) {
    // RFC 5321: 5yz is a permanent refusal, except 503 (bad command sequence), which a new
    // connection can clear. 4yz is transient. The server's own text says which refusal it was
    // (it never echoes the password): mailbox unavailable, relay denied, no STARTTLS.
    const permanent = reply >= 500 && reply !== 503;
    return new UpstreamError(
      'upstream_http',
      permanent ? 'permanent' : 'transient',
      `SMTP server answered ${String(reply)}${replyText(err)}`,
      { status: reply, cause: err },
    );
  }
  if (code === 'EABORT') {
    // The worker stopped the step: a drain or a lost lease, which records nothing (the run is
    // picked up again as it was). The deadline has its own message, from send().
    return new UpstreamError('upstream_timeout', 'transient', 'SMTP send aborted', { cause: err });
  }
  if (code === 'ETIMEDOUT') {
    return new UpstreamError('upstream_timeout', 'transient', 'SMTP server timed out', {
      cause: err,
    });
  }
  const original =
    isErrorLike(err) && typeof err['originalCode'] === 'string' ? err['originalCode'] : undefined;
  if (original !== undefined && CERTIFICATE_CODES.has(original)) {
    // A bad certificate stays bad on the next attempt: expired, self-signed, wrong host.
    return new UpstreamError(
      'upstream_network',
      'permanent',
      `SMTP TLS refused (${original}): ${message}`,
      {
        cause: err,
      },
    );
  }
  if (code !== undefined && CONNECTION_CODES.has(code)) {
    return new UpstreamError('upstream_network', 'transient', `SMTP connection failed (${code})`, {
      cause: err,
    });
  }
  return new UpstreamError('invalid_request', 'permanent', `SMTP send refused: ${message}`, {
    cause: err,
  });
}

function decodeUser(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error('RELAY_SMTP_URL has a user name with a broken percent escape');
  }
}

function defaultConnect(connection: SmtpConnection): SmtpMailer {
  const mailer = createTransport({ ...connection, auth: connection.auth });
  return {
    sendMail: (mail) => mailer.sendMail(mail),
    close: () => {
      mailer.close();
    },
  };
}

/**
 * SMTP as an EmailTransport (REQ-627), on nodemailer. SMTP has no idempotency key, so the step key
 * becomes the Message-ID: a crash, or a timeout or dropped connection after DATA, can leave a
 * message the server accepted but the worker never recorded. The next attempt sends it again with
 * the same Message-ID, which a receiver or a duplicate count can match, but nothing can prevent.
 * The password is the step's credential secret; the user name, host and port come from
 * RELAY_SMTP_URL.
 */
export class SmtpTransport implements EmailTransport {
  readonly name = 'smtp';
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly user: string | null;
  private readonly connect: (connection: SmtpConnection) => SmtpMailer;

  constructor(private readonly config: SmtpTransportConfig) {
    const url = new URL(config.url);
    if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
      throw new Error('RELAY_SMTP_URL must be smtp:// or smtps://');
    }
    if (url.password !== '') throw new Error('RELAY_SMTP_URL must not hold a password');
    this.secure = url.protocol === 'smtps:';
    if (!this.secure && url.username !== '' && !config.requireTls) {
      // AUTH over a connection that never upgraded sends the password in clear.
      throw new Error('RELAY_SMTP_URL names a user, so smtp:// needs RELAY_SMTP_REQUIRE_TLS=true');
    }
    this.host = url.hostname.replace(/^\[|\]$/g, '');
    this.port = url.port === '' ? (this.secure ? 465 : 587) : Number(url.port);
    this.user = url.username === '' ? null : decodeUser(url.username);
    this.connect = config.connect ?? defaultConnect;
  }

  async send(message: EmailMessage, options: EmailSendOptions): Promise<EmailReceipt> {
    if (this.user !== null && options.credential === null) {
      throw new UpstreamError(
        'invalid_request',
        'permanent',
        'RELAY_SMTP_URL names a user, so the send_email node needs credential: {"$secret": "NAME"}',
      );
    }
    if (options.signal.aborted) {
      throw new UpstreamError('upstream_timeout', 'transient', 'SMTP send aborted');
    }
    // ASCII only: msg-id is a structured header nodemailer doesn't encode, so an IDN sender's
    // domain goes in as its punycode form.
    const sender = message.from.slice(message.from.lastIndexOf('@') + 1).replace(/[>\s].*$/, '');
    const domain = domainToASCII(sender) || 'relay.invalid';
    const messageId = `<${options.idempotencyKey.replace(/[^A-Za-z0-9._-]/g, '.')}@${domain}>`;
    const signal = AbortSignal.any([
      options.signal,
      AbortSignal.timeout(this.config.timeoutMs * DEADLINE_TIMEOUTS),
    ]);
    const mailer = this.connect({
      host: this.host,
      port: this.port,
      secure: this.secure,
      requireTLS: !this.secure && this.config.requireTls,
      ...(this.user === null || options.credential === null
        ? {}
        : { auth: { user: this.user, pass: options.credential } }),
      connectionTimeout: this.config.timeoutMs,
      greetingTimeout: this.config.timeoutMs,
      socketTimeout: this.config.timeoutMs,
    });
    try {
      const info = await mailer.sendMail({
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html === undefined ? {} : { html: message.html }),
        ...(message.attachments === undefined
          ? {}
          : {
              attachments: message.attachments.map((a) => ({
                filename: a.filename,
                content: Buffer.from(a.content.buffer, a.content.byteOffset, a.content.byteLength),
              })),
            }),
        ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
        messageId,
        disableFileAccess: true,
        disableUrlAccess: true,
        signal,
      });
      const status = Number(/^\d{3}/.exec(info.response ?? '')?.[0] ?? 250);
      return { messageId: info.messageId, status, replayed: false };
    } catch (err) {
      if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
        // Only the deadline fired: the server kept the session alive past its whole budget.
        throw new UpstreamError(
          'upstream_timeout',
          'transient',
          `SMTP send ran past its deadline (${String(DEADLINE_TIMEOUTS)} x RELAY_SMTP_TIMEOUT_MS)`,
          { cause: err },
        );
      }
      throw smtpFailure(err);
    } finally {
      mailer.close();
    }
  }
}
