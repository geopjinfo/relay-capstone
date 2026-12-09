import { createHmac } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { BillingEvent } from '@relay/db';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createBillingWebhookController } from '../../../src/controllers/billing-webhook-controller.js';
import { billingWebhookRoutes } from '../../../src/routes/billing-webhook-routes.js';
import { createStripeWebhookService } from '../../../src/services/stripe-webhook-service.js';

const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: 't'.repeat(43),
});
const SECRET = 'whsec_route_test_secret';
const NOW = 1_765_000_000;

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
});

function build(applied: BillingEvent[]): RelayFastify {
  app = buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [],
    publicRoutes: [
      billingWebhookRoutes({
        controller: createBillingWebhookController(
          createStripeWebhookService({
            billing: {
              apply: (e) => {
                applied.push(e);
                return Promise.resolve('applied');
              },
            },
            secrets: [SECRET],
          }),
        ),
        now: () => NOW,
      }),
    ],
  });
  return app;
}

// Stripe sends compact JSON; a re-encoded body would break the signature, so the bytes matter.
const body =
  '{"id":"evt_9","type":"customer.subscription.updated","created":1764999990,' +
  '"data":{"object":{"id":"sub_9","customer":"cus_9","status":"active",' +
  '"metadata":{"org_id":"org_default","plan_key":"team"}}}}';
const sig = (raw: string) =>
  `t=${String(NOW)},v1=${createHmac('sha256', SECRET)
    .update(`${String(NOW)}.${raw}`)
    .digest('hex')}`;

describe('Stripe webhook route (REQ-771)', () => {
  it('REQ-771: a signed event over the exact bytes is applied without any Relay credential', async () => {
    const applied: BillingEvent[] = [];
    const res = await build(applied).inject({
      method: 'POST',
      url: '/billing/stripe/webhook',
      headers: { 'content-type': 'application/json', 'stripe-signature': sig(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ outcome: 'applied' });
    expect(applied).toHaveLength(1);
  });

  it('REQ-771: a missing signature is 401 and a wrong one 403, and nothing is applied', async () => {
    const applied: BillingEvent[] = [];
    const api = build(applied);
    const missing = await api.inject({
      method: 'POST',
      url: '/billing/stripe/webhook',
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(missing.statusCode).toBe(401);
    const tampered = await api.inject({
      method: 'POST',
      url: '/billing/stripe/webhook',
      headers: { 'content-type': 'application/json', 'stripe-signature': sig(body) },
      payload: body.replace('"team"', '"free"'),
    });
    expect(tampered.statusCode).toBe(403);
    expect(applied).toEqual([]);
  });

  it('REQ-771: a signature older than the tolerance is 403 even over the right bytes', async () => {
    const applied: BillingEvent[] = [];
    const old = NOW - 3600;
    const stale = `t=${String(old)},v1=${createHmac('sha256', SECRET)
      .update(`${String(old)}.${body}`)
      .digest('hex')}`;
    const res = await build(applied).inject({
      method: 'POST',
      url: '/billing/stripe/webhook',
      headers: { 'content-type': 'application/json', 'stripe-signature': stale },
      payload: body,
    });
    expect(res.statusCode).toBe(403);
    expect(applied).toEqual([]);
  });

  it('REQ-771: a query string on the webhook URL still verifies over the raw bytes', async () => {
    const applied: BillingEvent[] = [];
    const res = await build(applied).inject({
      method: 'POST',
      url: '/billing/stripe/webhook?source=stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': sig(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(applied).toHaveLength(1);
  });
});
