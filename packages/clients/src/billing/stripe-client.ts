import { randomUUID } from 'node:crypto';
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
  /** Aborts every call this client makes (shutdown, an abandoned request); required so none is uncancellable. */
  readonly signal: AbortSignal;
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
const recurringPrice = z.object({
  id: z.string(),
  currency: z.string(),
  unit_amount: z.number().int().nonnegative(),
  recurring: z.object({ interval: z.enum(['day', 'week', 'month', 'year']) }),
});
const subscription = z.object({
  id: z.string(),
  items: z.object({
    data: z
      .array(
        z.object({
          id: z.string(),
          price: recurringPrice,
        }),
      )
      .min(1),
  }),
});
const updated = z.object({ id: z.string(), pending_update: z.unknown().nullable().optional() });
const preview = z.object({
  amount_due: z.number().int(),
  currency: z.string(),
  lines: z.object({ data: z.array(z.object({ amount: z.number().int() })) }),
});

/** A recurring price as Stripe holds it: amounts in the currency's smallest unit. */
export interface StripePrice {
  readonly id: string;
  readonly currency: string;
  readonly unitAmount: number;
  readonly interval: 'day' | 'week' | 'month' | 'year';
}

/** The one priced item a Relay subscription has. */
export interface StripeSubscription {
  readonly id: string;
  readonly itemId: string;
  readonly price: StripePrice;
}

/** Switching the subscription's item to another price, prorated as of `prorationDate`. */
export interface PriceChange {
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly itemId: string;
  readonly priceId: string;
  /** Unix seconds; the preview and the change pass the same one so they charge the same. */
  readonly prorationDate: number;
}

/** What the switch would charge now: `credit` is the unused time handed back (zero or less). */
export interface PriceChangePreview {
  readonly amountDue: number;
  readonly currency: string;
  readonly credit: number;
}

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
  getPrice(priceId: string): Promise<StripePrice>;
  getSubscription(subscriptionId: string): Promise<StripeSubscription>;
  previewPriceChange(change: PriceChange): Promise<PriceChangePreview>;
  /**
   * Invoices the prorated difference at once and applies the switch only once that is paid;
   * `pending` when the payment didn't go through and Stripe holds the switch back.
   */
  changePrice(change: PriceChange, idempotencyKey: string): Promise<{ readonly pending: boolean }>;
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

  // A GET passes no form and no key: reads are safe to repeat.
  async function call(
    path: string,
    form: Readonly<Record<string, string>> | null,
    idempotencyKey: string | null,
  ): Promise<unknown> {
    const res: ExchangeResponse = await exchange(
      {
        method: form === null ? 'GET' : 'POST',
        url: `${base}${path}`,
        headers: {
          authorization: `Bearer ${config.secretKey}`,
          'stripe-version': STRIPE_API_VERSION,
          ...(idempotencyKey === null ? {} : { 'idempotency-key': idempotencyKey }),
        },
        ...(form === null ? {} : { form }),
      },
      {
        timeoutMs: config.timeoutMs,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        signal: config.signal,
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

  const post = (path: string, form: Readonly<Record<string, string>>, key: string) =>
    call(path, form, key);
  const priceOf = (p: z.infer<typeof recurringPrice>): StripePrice => ({
    id: p.id,
    currency: p.currency,
    unitAmount: p.unit_amount,
    interval: p.recurring.interval,
  });
  const changeForm = (c: PriceChange): Record<string, string> => ({
    'items[0][id]': c.itemId,
    'items[0][price]': c.priceId,
    proration_date: String(c.prorationDate),
  });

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
    async getPrice(priceId) {
      return priceOf(
        parsed(recurringPrice, await call(`/v1/prices/${encodeURIComponent(priceId)}`, null, null)),
      );
    },
    async getSubscription(subscriptionId) {
      const sub = parsed(
        subscription,
        await call(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, null, null),
      );
      // Checkout makes one line item per subscription (createCheckoutSession).
      const [item] = sub.items.data;
      if (item === undefined || sub.items.data.length !== 1)
        throw new StripeError(200, 'invalid_response', 'the subscription has more than one item');
      return {
        id: sub.id,
        itemId: item.id,
        price: priceOf(item.price),
      };
    },
    async previewPriceChange(change) {
      const form: Record<string, string> = {
        customer: change.customerId,
        subscription: change.subscriptionId,
        'subscription_details[items][0][id]': change.itemId,
        'subscription_details[items][0][price]': change.priceId,
        'subscription_details[proration_date]': String(change.prorationDate),
        'subscription_details[proration_behavior]': 'always_invoice',
      };
      // A preview creates nothing, so a fresh key each time is safe.
      const body = parsed(
        preview,
        await post('/v1/invoices/create_preview', form, `relay-preview-${randomUUID()}`),
      );
      return {
        amountDue: body.amount_due,
        currency: body.currency,
        credit: body.lines.data.reduce((sum, l) => (l.amount < 0 ? sum + l.amount : sum), 0),
      };
    },
    async changePrice(change, idempotencyKey) {
      const body = await post(
        `/v1/subscriptions/${encodeURIComponent(change.subscriptionId)}`,
        {
          ...changeForm(change),
          proration_behavior: 'always_invoice',
          // Without it a declined card would still switch the price and start dunning.
          payment_behavior: 'pending_if_incomplete',
        },
        idempotencyKey,
      );
      const sub = parsed(updated, body);
      return { pending: sub.pending_update !== undefined && sub.pending_update !== null };
    },
  };
}
