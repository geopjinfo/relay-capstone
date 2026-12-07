import {
  UpstreamError,
  type EmailMessage,
  type EmailReceipt,
  type EmailSendOptions,
  type EmailTransport,
  type OutboundResponse,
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
 * 4xx (a bad key, a sender domain Resend hasn't verified) is permanent, except a 409 for a
 * request with the same key still in flight.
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
    const response = await this.send409Aware(message, options.credential, options);
    const id = isRecord(response.body) ? response.body['id'] : undefined;
    if (typeof id !== 'string' || id === '') {
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'Resend answered without a message id',
        { status: response.status, replayed: response.replayed },
      );
    }
    // Resend answers a repeated key from its cache with no marker, so `replayed` stays false: a
    // retry that Resend deduplicated looks like a fresh send in the step's attempt record.
    return { messageId: id, status: response.status, replayed: response.replayed };
  }

  /**
   * Resend answers 409 `concurrent_idempotent_requests` while an earlier request with the same key
   * is still running, as after a timeout and a quick retry. That send may well land, so it is
   * transient; every other 409 (the same key with a different body) stays permanent.
   */
  private async send409Aware(
    message: EmailMessage,
    credential: string,
    options: EmailSendOptions,
  ): Promise<OutboundResponse> {
    try {
      return await this.request(message, credential, options);
    } catch (err) {
      if (
        err instanceof UpstreamError &&
        err.status === 409 &&
        isRecord(err.body) &&
        err.body['name'] === 'concurrent_idempotent_requests'
      ) {
        throw new UpstreamError(
          'upstream_http',
          'transient',
          'Resend is still handling an earlier send with this key',
          { status: 409, body: err.body, cause: err },
        );
      }
      throw err;
    }
  }

  private request(
    message: EmailMessage,
    credential: string,
    options: EmailSendOptions,
  ): Promise<OutboundResponse> {
    return this.config.client.send(
      {
        method: 'POST',
        url: this.url,
        headers: { authorization: `Bearer ${credential}` },
        body: {
          from: message.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html === undefined ? {} : { html: message.html }),
          // Resend takes a file as base64 content and infers its type from the name (REQ-463).
          ...(message.attachments === undefined
            ? {}
            : {
                attachments: message.attachments.map((a) => ({
                  filename: a.filename,
                  content: Buffer.from(a.content).toString('base64'),
                })),
              }),
          ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
        },
        idempotencyKey: options.idempotencyKey,
      },
      options.signal,
    );
  }
}
