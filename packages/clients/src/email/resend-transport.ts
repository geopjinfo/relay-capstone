import {
  UpstreamError,
  type EmailMessage,
  type EmailReceipt,
  type EmailSendOptions,
  type EmailTransport,
  type SideEffectClient,
} from '@relay/engine';

export interface ResendTransportConfig {
  /** The worker's outbound client: its timeout, size cap and SSRF guard apply here too. */
  readonly client: SideEffectClient;
  /** RELAY_RESEND_URL; https://api.resend.com unless a test or a proxy says otherwise. */
  readonly baseUrl?: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Resend's HTTPS api as an EmailTransport (REQ-626). The step key goes out as Resend's
 * `Idempotency-Key`, so a retry after a lost answer returns the first send for 24 hours instead
 * of sending again. 429, 5xx and timeouts are transient through the client's classing; any other
 * 4xx (a bad key, a sender domain Resend hasn't verified) is permanent.
 */
export class ResendTransport implements EmailTransport {
  readonly name = 'resend';
  private readonly url: string;

  constructor(private readonly config: ResendTransportConfig) {
    this.url = `${(config.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '')}/emails`;
  }

  async send(message: EmailMessage, options: EmailSendOptions): Promise<EmailReceipt> {
    if (options.credential === null) {
      throw new UpstreamError(
        'invalid_request',
        'permanent',
        'Resend needs an api key: give the send_email node credential: {"$secret": "NAME"}',
      );
    }
    const response = await this.config.client.send(
      {
        method: 'POST',
        url: this.url,
        headers: { authorization: `Bearer ${options.credential}` },
        body: {
          from: message.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
        },
        idempotencyKey: options.idempotencyKey,
      },
      options.signal,
    );
    const id = isRecord(response.body) ? response.body['id'] : undefined;
    if (typeof id !== 'string' || id === '') {
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'Resend answered without a message id',
        { status: response.status, replayed: response.replayed },
      );
    }
    return { messageId: id, status: response.status, replayed: response.replayed };
  }
}
