import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createStripeClient,
  STRIPE_API_VERSION,
  StripeError,
} from '../../src/billing/stripe-client.js';

const json = { headers: { 'content-type': 'application/json' } };
let agent: MockAgent;
let seen: { path: string; headers: Record<string, string>; form: URLSearchParams }[];

beforeEach(() => {
  agent = new MockAgent();
  agent.disableNetConnect();
  seen = [];
});
afterEach(async () => {
  await agent.close();
});

function reply(path: string, statusCode: number, data: object, method: 'GET' | 'POST' = 'POST') {
  agent
    .get('https://api.stripe.com')
    .intercept({ path, method })
    .reply((opts) => {
      seen.push({
        path,
        headers: Object.fromEntries(
          Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
        ),
        form: new URLSearchParams(typeof opts.body === 'string' ? opts.body : ''),
      });
      return { statusCode, data, responseOptions: json };
    });
}

const stripe = () =>
  createStripeClient({
    secretKey: 'sk_test_x',
    timeoutMs: 1_000,
    signal: new AbortController().signal,
    dispatcher: agent,
  });

describe('Stripe client (REQ-771)', () => {
  it('REQ-771: checkout posts a subscription session for the org with a pinned version and an idempotency key', async () => {
    reply('/v1/checkout/sessions', 200, { id: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' });
    const s = await stripe().createCheckoutSession({
      customerId: 'cus_1',
      priceId: 'price_team',
      orgId: 'org_a',
      planKey: 'team',
      successUrl: 'https://relay.example/#/org/a/billing?done=1',
      cancelUrl: 'https://relay.example/#/org/a/billing',
      idempotencyKey: 'org_a:checkout:1',
    });
    expect(s).toEqual({ id: 'cs_1', url: 'https://checkout.stripe.com/c/cs_1' });
    const [req] = seen;
    expect(req?.headers).toMatchObject({
      authorization: 'Bearer sk_test_x',
      'stripe-version': STRIPE_API_VERSION,
      'content-type': 'application/x-www-form-urlencoded',
    });
    expect(req?.headers['idempotency-key']).toBe('org_a:checkout:1');
    expect(Object.fromEntries(req?.form ?? [])).toEqual({
      mode: 'subscription',
      customer: 'cus_1',
      'line_items[0][price]': 'price_team',
      'line_items[0][quantity]': '1',
      success_url: 'https://relay.example/#/org/a/billing?done=1',
      cancel_url: 'https://relay.example/#/org/a/billing',
      client_reference_id: 'org_a',
      'subscription_data[metadata][org_id]': 'org_a',
      'subscription_data[metadata][plan_key]': 'team',
    });
  });

  it('REQ-771: a customer is created once per idempotency key and the portal returns its URL', async () => {
    reply('/v1/customers', 200, { id: 'cus_9' });
    reply('/v1/billing_portal/sessions', 200, {
      id: 'bps_1',
      url: 'https://billing.stripe.com/p/1',
    });
    expect(await stripe().createCustomer('org_a', 'org_a:customer')).toEqual({ id: 'cus_9' });
    expect(seen[0]?.headers['idempotency-key']).toBe('org_a:customer');
    expect(Object.fromEntries(seen[0]?.form ?? [])).toEqual({ 'metadata[org_id]': 'org_a' });
    expect(
      await stripe().createPortalSession('cus_9', 'https://relay.example/', 'org_a:portal:1'),
    ).toMatchObject({
      url: 'https://billing.stripe.com/p/1',
    });
  });

  it('REQ-771: a meter event goes out with its identifier as both dedupe id and idempotency key', async () => {
    reply('/v1/billing/meter_events', 200, { object: 'billing.meter_event' });
    await stripe().sendMeterEvent({
      eventName: 'relay_runs',
      customerId: 'cus_9',
      value: 42,
      timestamp: 1_765_000_000,
      identifier: 'org_a:2026-12-08:runs',
    });
    expect(seen[0]?.headers['idempotency-key']).toBe('org_a:2026-12-08:runs');
    expect(Object.fromEntries(seen[0]?.form ?? [])).toEqual({
      event_name: 'relay_runs',
      'payload[stripe_customer_id]': 'cus_9',
      'payload[value]': '42',
      identifier: 'org_a:2026-12-08:runs',
      timestamp: '1765000000',
    });
    await expect(
      stripe().sendMeterEvent({
        eventName: 'relay_runs',
        customerId: 'cus_9',
        value: -1,
        timestamp: 1,
        identifier: 'x',
      }),
    ).rejects.toThrow(RangeError);
    for (const bad of [
      { value: 1.5, timestamp: 1 },
      { value: 1, timestamp: 1.5 },
      { value: 1, timestamp: -1 },
    ])
      await expect(
        stripe().sendMeterEvent({ eventName: 'r', customerId: 'cus_9', identifier: 'x', ...bad }),
      ).rejects.toThrow(RangeError);
    expect(seen).toHaveLength(1);
  });

  it("REQ-771: Stripe's error message is cut to 300 characters", async () => {
    reply('/v1/customers', 400, {
      error: { code: 'parameter_invalid', message: 'x'.repeat(1_000) },
    });
    await expect(stripe().createCustomer('org_a', 'k')).rejects.toMatchObject({
      message: 'x'.repeat(300),
    });
  });

  it("REQ-771: a non-2xx answer throws StripeError with Stripe's code, never the request", async () => {
    reply('/v1/customers', 402, {
      error: { code: 'card_declined', message: 'Your card was declined.' },
    });
    const err = await stripe()
      .createCustomer('org_a', 'k')
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(StripeError);
    expect(err).toMatchObject({
      status: 402,
      code: 'card_declined',
      message: 'Your card was declined.',
    });
    expect(String(err)).not.toContain('sk_test_x');
  });

  it('REQ-771: a malformed success answer fails loudly', async () => {
    reply('/v1/checkout/sessions', 200, { id: 'cs_1' });
    await expect(
      stripe().createCheckoutSession({
        customerId: 'cus_1',
        priceId: 'p',
        orgId: 'o',
        planKey: 'team',
        successUrl: 'https://a.example',
        cancelUrl: 'https://a.example',
        idempotencyKey: 'k',
      }),
    ).rejects.toMatchObject({ name: 'StripeError', code: 'invalid_response' });
  });

  const PRICE = {
    id: 'price_year',
    currency: 'usd',
    unit_amount: 20000,
    recurring: { interval: 'year' },
  };
  const CHANGE = {
    customerId: 'cus_1',
    subscriptionId: 'sub_1',
    itemId: 'si_1',
    priceId: 'price_year',
    prorationDate: 1_800_000_000,
  };

  it('REQ-771: prices and subscriptions are read with a GET that carries no idempotency key', async () => {
    reply('/v1/prices/price_year', 200, PRICE, 'GET');
    reply(
      '/v1/subscriptions/sub_1',
      200,
      {
        id: 'sub_1',
        items: {
          data: [{ id: 'si_1', price: { ...PRICE, id: 'price_m' } }],
        },
      },
      'GET',
    );
    expect(await stripe().getPrice('price_year')).toEqual({
      id: 'price_year',
      currency: 'usd',
      unitAmount: 20000,
      interval: 'year',
    });
    expect(seen[0]?.headers['idempotency-key']).toBeUndefined();
    expect(seen[0]?.headers['stripe-version']).toBe(STRIPE_API_VERSION);
    expect(await stripe().getSubscription('sub_1')).toMatchObject({
      id: 'sub_1',
      itemId: 'si_1',
      price: { id: 'price_m' },
    });
  });

  it('REQ-771: a subscription with more than one item is refused, since Relay made it with one', async () => {
    const item = { id: 'si_1', price: PRICE };
    reply('/v1/subscriptions/sub_2', 200, { id: 'sub_2', items: { data: [item, item] } }, 'GET');
    await expect(stripe().getSubscription('sub_2')).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('REQ-771: the preview and the change send the same item, price and proration time', async () => {
    reply('/v1/invoices/create_preview', 200, {
      amount_due: 18500,
      currency: 'usd',
      lines: { data: [{ amount: -1500 }, { amount: 20000 }] },
    });
    reply('/v1/subscriptions/sub_1', 200, { id: 'sub_1', pending_update: null });
    reply('/v1/subscriptions/sub_1', 200, { id: 'sub_1', pending_update: { expires_at: 1 } });
    expect(await stripe().previewPriceChange(CHANGE)).toEqual({
      amountDue: 18500,
      currency: 'usd',
      credit: -1500,
    });
    expect(Object.fromEntries(seen[0]?.form ?? [])).toEqual({
      customer: 'cus_1',
      subscription: 'sub_1',
      'subscription_details[items][0][id]': 'si_1',
      'subscription_details[items][0][price]': 'price_year',
      'subscription_details[proration_date]': '1800000000',
      'subscription_details[proration_behavior]': 'always_invoice',
    });
    expect(await stripe().changePrice(CHANGE, 'relay-change-1')).toEqual({ pending: false });
    expect(seen[1]?.headers['idempotency-key']).toBe('relay-change-1');
    expect(Object.fromEntries(seen[1]?.form ?? [])).toEqual({
      'items[0][id]': 'si_1',
      'items[0][price]': 'price_year',
      proration_date: '1800000000',
      proration_behavior: 'always_invoice',
      payment_behavior: 'pending_if_incomplete',
    });
    // A declined card: Stripe holds the switch back as a pending update.
    expect(await stripe().changePrice(CHANGE, 'relay-change-2')).toEqual({ pending: true });
  });

  it('REQ-771 (D-2662): aborting the signal cancels a call that is waiting for Stripe', async () => {
    agent
      .get('https://api.stripe.com')
      .intercept({ path: '/v1/customers', method: 'POST' })
      .reply(200, { id: 'cus_1' }, json)
      .delay(5_000);
    const stop = new AbortController();
    const client = createStripeClient({
      secretKey: 'sk_test_x',
      timeoutMs: 10_000,
      signal: stop.signal,
      dispatcher: agent,
    });
    const pending = client.createCustomer('org_a', 'k1');
    setTimeout(() => {
      stop.abort();
    }, 20);
    await expect(pending).rejects.toMatchObject({ message: 'upstream call aborted' });
  });
});
