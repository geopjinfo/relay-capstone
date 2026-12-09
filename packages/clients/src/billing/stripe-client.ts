import type { Dispatcher } from 'undici';
import { z } from 'zod';
import { exchange, type ExchangeResponse } from '../http/exchange.js';

/** The Stripe API version every request pins, so a dashboard upgrade can't change shapes. */
export const STRIPE_API_VERSION = '2026-11-18.endive';

export interface StripeClientConfig {
  readonly secretKey: string;
  /** https://api.stripe.com unless a test or a proxy says otherwise. */
  readonly baseUrl?: string;
  readonly timeoutMs: number;
  readonly dispatcher?: Dispatcher;
}

/** A Stripe answer other than 2xx; `code` is Stripe's error code when it sent one. */
export class StripeError extends Error {
  override readonly name = 'StripeError';
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

const errorBody = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }),
});
const session = z.object({ id: z.string(), url: z.url() });
const customer = z.object({ id: z.string().startsWith('cus_') });

export interface CheckoutRequest {
  readonly customerId: string;
  readonly priceId: string;
  readonly orgId: string;
  readonly planKey: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
  /** The caller's own key, reused on its retry, so a lost answer can't make a second session. */
  readonly idempotencyKey: string;
}

export interface MeterEvent {
  readonly eventName: string;
  readonly customerId: string;
  readonly value: number;
  /** Unix seconds; Stripe takes events up to 35 days old. */
  readonly timestamp: number;
  /** Stripe dedupes on it for 24 hours; the caller keeps its own record beyond that. */
  readonly identifier: string;
}

export interface StripeClient {
  createCustomer(orgId: string, idempotencyKey: string): Promise<{ readonly id: string }>;
  createCheckoutSession(
    req: CheckoutRequest,
  ): Promise<{ readonly id: string; readonly url: string }>;
  createPortalSession(
    customerId: string,
    returnUrl: string,
    idempotencyKey: string,
  ): Promise<{ readonly id: string; readonly url: string }>;
  sendMeterEvent(event: MeterEvent): Promise<void>;
}

// Stripe's API takes form bodies; nested keys go in brackets.
const MAX_RESPONSE_BYTES = 256 * 1024;

/** A 2xx that isn't the object asked for: Stripe's side changed, not ours. */
function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success)
    throw new StripeError(200, 'invalid_response', 'Stripe answered with an unexpected shape');
  return r.data;
}

/**
 * Stripe over plain HTTPS (REQ-771, D-2074): four calls, each with a timeout, a pinned API
 * version and an Idempotency-Key, so a retry after a lost answer doesn't make a second object.
 */
export function createStripeClient(config: StripeClientConfig): StripeClient {
  const base = (config.baseUrl ?? 'https://api.stripe.com').replace(/\/+$/, '');

  async function post(
    path: string,
    form: Readonly<Record<string, string>>,
    idempotencyKey: string,
  ): Promise<unknown> {
    const res: ExchangeResponse = await exchange(
      {
        method: 'POST',
        url: `${base}${path}`,
        headers: {
          authorization: `Bearer ${config.secretKey}`,
          'stripe-version': STRIPE_API_VERSION,
          'idempotency-key': idempotencyKey,
        },
        form,
      },
      {
        timeoutMs: config.timeoutMs,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        signal: new AbortController().signal,
        dispatcher: config.dispatcher,
      },
    );
    if (res.status >= 200 && res.status < 300) return res.body;
    const parsed = errorBody.safeParse(res.body);
    // Stripe's own message, never the request: the form can carry customer ids and URLs.
    throw new StripeError(
      res.status,
      parsed.success ? (parsed.data.error.code ?? null) : null,
      parsed.success && parsed.data.error.message !== undefined
        ? parsed.data.error.message.slice(0, 300)
        : `Stripe answered ${String(res.status)}`,
    );
  }

  return {
    async createCustomer(orgId, idempotencyKey) {
      const body = await post('/v1/customers', { 'metadata[org_id]': orgId }, idempotencyKey);
      return { id: parsed(customer, body).id };
    },
    async createCheckoutSession(req) {
      const body = await post(
        '/v1/checkout/sessions',
        {
          mode: 'subscription',
          customer: req.customerId,
          'line_items[0][price]': req.priceId,
          'line_items[0][quantity]': '1',
          success_url: req.successUrl,
          cancel_url: req.cancelUrl,
          client_reference_id: req.orgId,
          // On the subscription too, so its later events name the org without a lookup.
          'subscription_data[metadata][org_id]': req.orgId,
          'subscription_data[metadata][plan_key]': req.planKey,
        },
        req.idempotencyKey,
      );
      const s = parsed(session, body);
      return { id: s.id, url: s.url };
    },
    async createPortalSession(customerId, returnUrl, idempotencyKey) {
      const body = await post(
        '/v1/billing_portal/sessions',
        { customer: customerId, return_url: returnUrl },
        idempotencyKey,
      );
      const s = parsed(session, body);
      return { id: s.id, url: s.url };
    },
    async sendMeterEvent(event) {
      if (!Number.isSafeInteger(event.value) || event.value < 0)
        throw new RangeError('a meter value is a non-negative whole number');
      if (!Number.isSafeInteger(event.timestamp) || event.timestamp <= 0)
        throw new RangeError('a meter timestamp is a positive whole number of Unix seconds');
      await post(
        '/v1/billing/meter_events',
        {
          event_name: event.eventName,
          'payload[stripe_customer_id]': event.customerId,
          'payload[value]': String(event.value),
          identifier: event.identifier,
          timestamp: String(event.timestamp),
        },
        event.identifier,
      );
    },
  };
}
