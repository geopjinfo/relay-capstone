/** A file the worker already fetched (REQ-463); the transport sends these bytes as they are. */
export interface EmailAttachment {
  readonly filename: string;
  readonly content: Uint8Array;
}

/** One email as a transport sends it (REQ-626). The sender is the worker's, never the run's. */
export interface EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** Sent beside text; template values in it are already escaped (REQ-463). */
  readonly html?: string;
  readonly attachments?: readonly EmailAttachment[];
  readonly replyTo?: string;
}

export interface EmailSendOptions {
  /** `{run_id}:{step_seq}`: the provider's idempotency key, or the SMTP Message-ID's local part. */
  readonly idempotencyKey: string;
  /** The step's `credential` secret, opened just before the send; null when it names none. */
  readonly credential: string | null;
  readonly signal: AbortSignal;
}

export interface EmailReceipt {
  /** The provider's id for the message, as it would show in its dashboard or logs. */
  readonly messageId: string;
  /** The transport's status for the send: an HTTP status, or an SMTP reply code. */
  readonly status: number;
  /** The provider answered from its idempotency cache. */
  readonly replayed: boolean;
}

/**
 * The engine's port for sending email (REQ-626, REQ-627). An adapter resolves with a receipt or
 * throws UpstreamError with its class: transient for what a retry can fix (a timeout, 429, a
 * provider 5xx), permanent otherwise. A transport owns its destination, so a step can't send the
 * credential anywhere else.
 */
export interface EmailTransport {
  /** The transport's name, such as `resend`, recorded on the step's output. */
  readonly name: string;
  send(message: EmailMessage, options: EmailSendOptions): Promise<EmailReceipt>;
}
