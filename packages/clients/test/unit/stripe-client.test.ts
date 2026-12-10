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

function reply(path: string, statusCode: number, data: object) {
  agent
    .get('https://api.stripe.com')
    .intercept({ path, method: 'POST' })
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
  createStripeClient({ secretKey: 'sk_test_x', timeoutMs: 1_000, dispatcher: agent });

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
});
