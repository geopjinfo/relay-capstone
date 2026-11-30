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
  readonly replyTo?: string;
  readonly messageId: string;
  /** Plain text only: nothing in a message may read a file or fetch a URL. */
  readonly disableFileAccess: true;
  readonly disableUrlAccess: true;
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

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/** An SMTP failure as the engine's error: 4xx and connection loss transient, 5xx permanent. */
export function smtpFailure(err: unknown): UpstreamError {
  const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined;
  const reply =
    isRecord(err) && typeof err['responseCode'] === 'number' ? err['responseCode'] : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (reply !== undefined) {
    // RFC 5321: 5yz is a permanent refusal, except 503 (bad command sequence), which a new
    // connection can clear. 4yz is transient.
    const permanent = reply >= 500 && reply !== 503;
    return new UpstreamError(
      'upstream_http',
      permanent ? 'permanent' : 'transient',
      `SMTP server answered ${String(reply)}`,
      { status: reply, cause: err },
    );
  }
  if (code === 'ETIMEDOUT') {
    return new UpstreamError('upstream_timeout', 'transient', 'SMTP server timed out', {
      cause: err,
    });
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
 * becomes the Message-ID: a crash after the server accepted the message and before the worker
 * recorded it sends it again with the same Message-ID, which a receiver or a duplicate count can
 * match, but which nothing can prevent. The password is the step's credential secret; the user
 * name, host and port come from RELAY_SMTP_URL.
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
    this.host = url.hostname.replace(/^\[|\]$/g, '');
    this.port = url.port === '' ? (this.secure ? 465 : 587) : Number(url.port);
    this.user = url.username === '' ? null : decodeURIComponent(url.username);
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
    const domain = message.from.slice(message.from.lastIndexOf('@') + 1).replace(/[>\s].*$/, '');
    const messageId = `<${options.idempotencyKey.replace(/[^A-Za-z0-9._-]/g, '.')}@${domain}>`;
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
    const abort = (): void => {
      mailer.close();
    };
    options.signal.addEventListener('abort', abort, { once: true });
    try {
      const info = await mailer.sendMail({
        from: message.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
        messageId,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      const status = Number(/^\d{3}/.exec(info.response ?? '')?.[0] ?? 250);
      return { messageId: info.messageId, status, replayed: false };
    } catch (err) {
      throw smtpFailure(err);
    } finally {
      options.signal.removeEventListener('abort', abort);
      mailer.close();
    }
  }
}
