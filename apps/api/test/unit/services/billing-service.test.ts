import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { BillingAccount } from '@relay/db';
import {
  CHECKOUT_WINDOW_MS,
  createBillingService,
  type BillingGateway,
  type BillingRepositories,
} from '../../../src/services/billing-service.js';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';

const log = pino({ level: 'silent' });
const RETURN = 'https://relay.example.com/console/#/billing';

function setup(account: Partial<BillingAccount> = {}, failWith?: Error) {
  const calls: { method: string; args: unknown[] }[] = [];
  const audit = fakeAudit();
  const repos: BillingRepositories = {
    billingAccounts: {
      current: () =>
        Promise.resolve({
          orgId: 'org_a',
          customerId: null,
          status: 'none',
          pastDueSince: null,
          ...account,
        }),
    },
    audit,
  };
  const reply = <T>(method: string, args: unknown[], value: T): Promise<T> => {
    calls.push({ method, args });
    return failWith === undefined ? Promise.resolve(value) : Promise.reject(failWith);
  };
  const stripe: BillingGateway = {
    createCustomer: (...args) => reply('createCustomer', args, { id: 'cus_new' }),
    createCheckoutSession: (...args) =>
      reply('createCheckoutSession', args, { url: 'https://checkout.stripe.com/c/pay/cs_1' }),
    createPortalSession: (...args) =>
      reply('createPortalSession', args, { url: 'https://billing.stripe.com/p/session/ps_1' }),
  };
  const service = createBillingService({
    uow: { transaction: (fn) => fn(repos) },
    stripe,
    prices: { team: 'price_team' },
    returnUrl: RETURN,
  });
  return { service, calls, audited: audit.events };
}

describe('billing checkout and portal (REQ-771 part three)', () => {
  it('REQ-771: a first checkout makes the org a customer under a stable key and starts a team session', async () => {
    const { service, calls, audited } = setup();
    const res = await service.checkout('team', log, TEST_SOURCE);
    expect(res).toEqual({ ok: true, value: { url: 'https://checkout.stripe.com/c/pay/cs_1' } });
    expect(calls[0]).toEqual({ method: 'createCustomer', args: ['org_a', 'relay-customer-org_a'] });
    expect(calls[1]?.args[0]).toMatchObject({
      customerId: 'cus_new',
      priceId: 'price_team',
      orgId: 'org_a',
      planKey: 'team',
      successUrl: `${RETURN}?checkout=done`,
      cancelUrl: `${RETURN}?checkout=cancelled`,
    });
    expect(audited).toMatchObject([
      { area: 'platform', action: 'checkout_started', targetId: 'org_a' },
    ]);
  });

  it('REQ-771: a second checkout within 10 minutes replays one session; a later one is new', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = 3 * CHECKOUT_WINDOW_MS;
      vi.setSystemTime(start + 1_000);
      const first = setup({ customerId: 'cus_a' });
      await first.service.checkout('team', log, TEST_SOURCE);
      vi.setSystemTime(start + CHECKOUT_WINDOW_MS - 1_000);
      await first.service.checkout('team', log, TEST_SOURCE);
      vi.setSystemTime(start + CHECKOUT_WINDOW_MS + 1_000);
      await first.service.checkout('team', log, TEST_SOURCE);
      expect(first.calls.map((c) => c.args[0])).toMatchObject([
        { idempotencyKey: 'relay-checkout-org_a-cus_a-3' },
        { idempotencyKey: 'relay-checkout-org_a-cus_a-3' },
        { idempotencyKey: 'relay-checkout-org_a-cus_a-4' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-771: a known customer is reused, and a canceled org can subscribe again', async () => {
    const { service, calls } = setup({ customerId: 'cus_old', status: 'canceled' });
    expect((await service.checkout('team', log, TEST_SOURCE)).ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['createCheckoutSession']);
    expect(calls[0]?.args[0]).toMatchObject({ customerId: 'cus_old' });
  });

  it('REQ-771: checkout is refused while a subscription is live, so nobody is billed twice', async () => {
    for (const status of ['active', 'past_due'] as const) {
      const { service, calls, audited } = setup({ customerId: 'cus_old', status });
      const res = await service.checkout('team', log, TEST_SOURCE);
      expect(res.ok ? null : res.error.code, status).toBe('invalid_request');
      expect(calls).toEqual([]);
      expect(audited).toEqual([]);
    }
  });

  it('REQ-771: the portal opens for a customer and returns to the billing page; without one it is 404', async () => {
    const known = setup({ customerId: 'cus_old', status: 'active' });
    expect(await known.service.portal(log, TEST_SOURCE)).toEqual({
      ok: true,
      value: { url: 'https://billing.stripe.com/p/session/ps_1' },
    });
    expect(known.calls[0]?.args.slice(0, 2)).toEqual(['cus_old', RETURN]);
    expect(known.audited).toMatchObject([{ action: 'portal_opened' }]);
    const none = setup();
    const res = await none.service.portal(log, TEST_SOURCE);
    expect(res.ok ? null : res.error.code).toBe('not_found');
    expect(none.calls).toEqual([]);
  });

  it('REQ-771: a Stripe failure in checkout or the portal propagates and nothing is audited', async () => {
    const { service, audited } = setup({}, new Error('stripe 500'));
    await expect(service.checkout('team', log, TEST_SOURCE)).rejects.toThrow('stripe 500');
    expect(audited).toEqual([]);
    const portal = setup({ customerId: 'cus_old' }, new Error('stripe 500'));
    await expect(portal.service.portal(log, TEST_SOURCE)).rejects.toThrow('stripe 500');
    expect(portal.audited).toEqual([]);
  });
});
