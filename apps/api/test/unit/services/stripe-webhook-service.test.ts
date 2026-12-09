import { createHmac } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { BillingEvent } from '@relay/db';
import { catalogPlan } from '@relay/engine';
import {
  billingStatusOf,
  createStripeWebhookService,
} from '../../../src/services/stripe-webhook-service.js';

const SECRET = 'whsec_test';
const NOW = 1_765_000_000;
const log = pino({ level: 'silent' });

function signed(body: object, secret = SECRET, t = NOW) {
  const raw = JSON.stringify(body);
  const v1 = createHmac('sha256', secret)
    .update(`${String(t)}.${raw}`)
    .digest('hex');
  return { raw, headers: { 'stripe-signature': `t=${String(t)},v1=${v1}` } };
}

function subEvent(type: string, status: string, metadata: Record<string, string>) {
  return {
    id: 'evt_1',
    type,
    created: NOW - 10,
    data: { object: { id: 'sub_1', customer: 'cus_1', status, metadata } },
  };
}

function setup() {
  const applied: BillingEvent[] = [];
  const service = createStripeWebhookService({
    billing: {
      apply: (e) => {
        applied.push(e);
        return Promise.resolve('applied');
      },
    },
    secrets: ['whsec_old', SECRET],
  });
  return { service, applied };
}

describe('Stripe webhook (REQ-771)', () => {
  it('REQ-771: a signed active subscription sets the catalog plan named in its metadata', async () => {
    const { service, applied } = setup();
    const { raw, headers } = signed(
      subEvent('customer.subscription.updated', 'active', { org_id: 'org_a', plan_key: 'team' }),
    );
    const res = await service.handle(raw, headers, NOW, log);
    expect(res).toEqual({ ok: true, value: { outcome: 'applied' } });
    expect(applied[0]).toMatchObject({
      eventId: 'evt_1',
      orgId: 'org_a',
      customerId: 'cus_1',
      subscriptionId: 'sub_1',
      status: 'active',
      plan: { key: 'team', limits: catalogPlan('team').limits },
      created: new Date((NOW - 10) * 1_000),
    });
  });

  it('REQ-771: a missing, wrong or stale signature is refused before anything is applied', async () => {
    const { service, applied } = setup();
    const body = subEvent('customer.subscription.updated', 'active', { org_id: 'org_a' });
    const missing = await service.handle(JSON.stringify(body), {}, NOW, log);
    expect(missing).toMatchObject({ ok: false, error: { code: 'webhook_signature_missing' } });
    const wrong = signed(body, 'whsec_other');
    expect(await service.handle(wrong.raw, wrong.headers, NOW, log)).toMatchObject({
      ok: false,
      error: { code: 'webhook_signature_invalid' },
    });
    const stale = signed(body, SECRET, NOW - 600);
    expect(await service.handle(stale.raw, stale.headers, NOW, log)).toMatchObject({
      ok: false,
      error: { code: 'webhook_signature_invalid' },
    });
    expect(applied).toEqual([]);
  });

  it('REQ-771: a deleted subscription drops the org to free; past_due keeps its plan', async () => {
    const { service, applied } = setup();
    const del = signed(subEvent('customer.subscription.deleted', 'canceled', { org_id: 'org_a' }));
    await service.handle(del.raw, del.headers, NOW, log);
    expect(applied[0]).toMatchObject({ status: 'canceled', plan: { key: 'free' } });
    const due = signed(
      subEvent('customer.subscription.updated', 'past_due', { org_id: 'org_a', plan_key: 'team' }),
    );
    await service.handle(due.raw, due.headers, NOW, log);
    expect(applied[1]).toMatchObject({ status: 'past_due', plan: null });
  });

  it('REQ-771: other events, subscriptions without an org and non-self-serve plan keys change no plan', async () => {
    const { service, applied } = setup();
    const invoice = signed({
      id: 'evt_2',
      type: 'invoice.paid',
      created: NOW,
      data: { object: {} },
    });
    expect(await service.handle(invoice.raw, invoice.headers, NOW, log)).toEqual({
      ok: true,
      value: { outcome: 'ignored' },
    });
    const noOrg = signed(subEvent('customer.subscription.created', 'active', {}));
    expect(await service.handle(noOrg.raw, noOrg.headers, NOW, log)).toEqual({
      ok: true,
      value: { outcome: 'ignored' },
    });
    const contact = signed(
      subEvent('customer.subscription.updated', 'active', { org_id: 'org_a', plan_key: 'contact' }),
    );
    await service.handle(contact.raw, contact.headers, NOW, log);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.plan).toBeNull();
  });

  it('REQ-771: a signed body that is not a Stripe event is a 400, not a 500', async () => {
    const { service } = setup();
    const junk = signed({ hello: 'world' });
    expect(await service.handle(junk.raw, junk.headers, NOW, log)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    const farFuture = signed({
      ...subEvent('customer.subscription.updated', 'active', { org_id: 'org_a' }),
      created: 9_999_999_999_999,
    });
    expect(await service.handle(farFuture.raw, farFuture.headers, NOW, log)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it("REQ-771: Stripe's statuses fold into active, past_due, canceled and none", () => {
    expect(
      [
        'active',
        'trialing',
        'past_due',
        'unpaid',
        'canceled',
        'incomplete_expired',
        'incomplete',
        'paused',
      ].map(billingStatusOf),
    ).toEqual(['active', 'active', 'past_due', 'past_due', 'canceled', 'canceled', 'none', 'none']);
  });
});
