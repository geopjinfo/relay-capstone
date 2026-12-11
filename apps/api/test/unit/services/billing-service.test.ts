import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { BillingAccount } from '@relay/db';
import {
  CHECKOUT_WINDOW_MS,
  createBillingService,
  PRICE_CACHE_MS,
  PRORATION_MAX_AGE_SECONDS,
  type BillingGateway,
  type BillingRepositories,
  type GatewayPrice,
} from '../../../src/services/billing-service.js';
import { fakeAudit, TEST_SOURCE } from '../../support/audit-fakes.js';

const log = pino({ level: 'silent' });
const RETURN = 'https://relay.example.com/console/#/billing';

const MONTH: GatewayPrice = {
  id: 'price_team',
  currency: 'usd',
  unitAmount: 2000,
  interval: 'month',
};
const YEAR: GatewayPrice = {
  id: 'price_year',
  currency: 'usd',
  unitAmount: 20000,
  interval: 'year',
};
const NOW_MS = 1_800_000_000_000;

function setup(
  account: Partial<BillingAccount> = {},
  failWith?: Error,
  opts: {
    yearly?: boolean;
    live?: GatewayPrice;
    now?: () => number;
    pending?: boolean;
    priceFails?: number;
    wrongInterval?: boolean;
  } = {},
) {
  const calls: { method: string; args: unknown[] }[] = [];
  const audit = fakeAudit();
  const repos: BillingRepositories = {
    billingAccounts: {
      current: () =>
        Promise.resolve({
          orgId: 'org_a',
          customerId: null,
          subscriptionId: null,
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
    getPrice: (...args) => {
      if ((opts.priceFails ?? 0) > 0) {
        opts.priceFails = (opts.priceFails ?? 0) - 1;
        calls.push({ method: 'getPrice', args });
        return Promise.reject(new Error('stripe 503'));
      }
      const price = args[0] === YEAR.id ? YEAR : MONTH;
      return reply(
        'getPrice',
        args,
        opts.wrongInterval === true ? { ...price, interval: 'month' } : price,
      );
    },
    getSubscription: (...args) =>
      reply('getSubscription', args, { id: 'sub_1', itemId: 'si_1', price: opts.live ?? MONTH }),
    previewPriceChange: (...args) =>
      reply('previewPriceChange', args, { amountDue: 18500, currency: 'usd', credit: -1500 }),
    changePrice: (...args) => reply('changePrice', args, { pending: opts.pending ?? false }),
  };
  const service = createBillingService({
    uow: { transaction: (fn) => fn(repos) },
    stripe,
    prices: { team: 'price_team', ...(opts.yearly === false ? {} : { teamYearly: YEAR.id }) },
    returnUrl: RETURN,
    now: opts.now ?? (() => NOW_MS),
  });
  return { service, calls, audited: audit.events };
}

// Price and subscription reads are checks, not Stripe writes.
const writes = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter((c) => c.method !== 'getPrice' && c.method !== 'getSubscription');

describe('billing checkout and portal (REQ-771 part three)', () => {
  it('REQ-771: a first checkout makes the org a customer under a stable key and starts a team session', async () => {
    const { service, calls, audited } = setup();
    const res = await service.checkout('team', log, TEST_SOURCE);
    expect(res).toEqual({ ok: true, value: { url: 'https://checkout.stripe.com/c/pay/cs_1' } });
    expect(writes(calls)[0]).toEqual({
      method: 'createCustomer',
      args: ['org_a', 'relay-customer-org_a'],
    });
    expect(writes(calls)[1]?.args[0]).toMatchObject({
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
      const first = setup({ customerId: 'cus_a' }, undefined, { now: () => Date.now() });
      await first.service.checkout('team', log, TEST_SOURCE);
      vi.setSystemTime(start + CHECKOUT_WINDOW_MS - 1_000);
      await first.service.checkout('team', log, TEST_SOURCE);
      vi.setSystemTime(start + CHECKOUT_WINDOW_MS + 1_000);
      await first.service.checkout('team', log, TEST_SOURCE);
      expect(writes(first.calls).map((c) => c.args[0])).toMatchObject([
        { idempotencyKey: 'relay-checkout-org_a-cus_a-price_team-3' },
        { idempotencyKey: 'relay-checkout-org_a-cus_a-price_team-3' },
        { idempotencyKey: 'relay-checkout-org_a-cus_a-price_team-4' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-771: a known customer is reused, and a canceled org can subscribe again', async () => {
    const { service, calls } = setup({ customerId: 'cus_old', status: 'canceled' });
    expect((await service.checkout('team', log, TEST_SOURCE)).ok).toBe(true);
    expect(writes(calls).map((c) => c.method)).toEqual(['createCheckoutSession']);
    expect(writes(calls)[0]?.args[0]).toMatchObject({ customerId: 'cus_old' });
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

describe('monthly or yearly billing (REQ-771 part four, D-2406)', () => {
  const LIVE = { customerId: 'cus_1', subscriptionId: 'sub_1', status: 'active' as const };

  it('REQ-771: checkout bills yearly when asked, under its own idempotency key; without a yearly price it is refused', async () => {
    const { service, calls, audited } = setup({ customerId: 'cus_a' });
    expect((await service.checkout('team', log, TEST_SOURCE, 'year')).ok).toBe(true);
    expect(writes(calls)[0]?.args[0]).toMatchObject({ priceId: 'price_year' });
    expect(JSON.stringify(writes(calls)[0]?.args[0])).toContain(
      'relay-checkout-org_a-cus_a-price_year-',
    );
    expect(audited).toMatchObject([
      { action: 'checkout_started', summary: { plan_key: 'team', interval: 'year' } },
    ]);
    const monthly = setup({ customerId: 'cus_a' }, undefined, { yearly: false });
    const refused = await monthly.service.checkout('team', log, TEST_SOURCE, 'year');
    expect(refused.ok ? null : refused.error.code).toBe('invalid_request');
    expect(monthly.calls).toEqual([]);
  });

  it('REQ-771: prices lists each offered interval from Stripe, cached, and names the live interval', async () => {
    const none = setup();
    expect(await none.service.prices(log)).toEqual({
      ok: true,
      value: {
        prices: [
          { plan_key: 'team', interval: 'month', amount: 2000, currency: 'usd' },
          { plan_key: 'team', interval: 'year', amount: 20000, currency: 'usd' },
        ],
        current_interval: null,
      },
    });
    await none.service.prices(log);
    expect(none.calls.filter((c) => c.method === 'getPrice')).toHaveLength(2);
    expect(none.calls.some((c) => c.method === 'getSubscription')).toBe(false);
    const yearly = setup(LIVE, undefined, { live: YEAR });
    const res = await yearly.service.prices(log);
    expect(res.ok ? res.value.current_interval : null).toBe('year');
    const monthlyOnly = setup({}, undefined, { yearly: false });
    const only = await monthlyOnly.service.prices(log);
    expect(only.ok ? only.value.prices.map((p) => p.interval) : null).toEqual(['month']);
  });

  it('REQ-771: without a live subscription the preview is the full price, paid at Checkout', async () => {
    const { service, calls } = setup({ status: 'canceled', customerId: 'cus_1' });
    expect(await service.preview('team', 'year', log)).toEqual({
      ok: true,
      value: {
        mode: 'checkout',
        amount_due: 20000,
        credit: 0,
        currency: 'usd',
        proration_date: null,
      },
    });
    expect(calls.map((c) => c.method)).toEqual(['getPrice']);
  });

  it('REQ-771: a live monthly subscription previews the prorated move to yearly at a pinned time', async () => {
    const { service, calls } = setup(LIVE);
    expect(await service.preview('team', 'year', log)).toEqual({
      ok: true,
      value: {
        mode: 'change',
        amount_due: 18500,
        credit: -1500,
        currency: 'usd',
        proration_date: NOW_MS / 1000,
      },
    });
    expect(calls.at(-1)).toEqual({
      method: 'previewPriceChange',
      args: [
        {
          customerId: 'cus_1',
          subscriptionId: 'sub_1',
          itemId: 'si_1',
          priceId: 'price_year',
          prorationDate: NOW_MS / 1000,
        },
      ],
    });
  });

  it('REQ-771: preview and change refuse the interval already billed, a past-due org and an unoffered yearly price', async () => {
    const same = setup(LIVE);
    const res = await same.service.preview('team', 'month', log);
    expect(res.ok ? null : res.error.message).toMatch(/already billed every month/);
    const due = setup({ ...LIVE, status: 'past_due' });
    const late = await due.service.preview('team', 'year', log);
    expect(late.ok ? null : late.error.message).toMatch(/failed invoice/);
    expect(due.calls).toEqual([]);
    const noYear = setup(LIVE, undefined, { yearly: false });
    const refused = await noYear.service.change('team', 'year', NOW_MS / 1000, log, TEST_SOURCE);
    expect(refused.ok ? null : refused.error.code).toBe('invalid_request');
    expect(noYear.calls).toEqual([]);
  });

  it('REQ-771: change applies the previewed proration time once per preview, and audits it', async () => {
    const at = NOW_MS / 1000 - 60;
    const { service, calls, audited } = setup(LIVE);
    expect(await service.change('team', 'year', at, log, TEST_SOURCE)).toEqual({
      ok: true,
      value: null,
    });
    expect(calls.at(-1)).toEqual({
      method: 'changePrice',
      args: [
        {
          customerId: 'cus_1',
          subscriptionId: 'sub_1',
          itemId: 'si_1',
          priceId: 'price_year',
          prorationDate: at,
        },
        `relay-change-org_a-sub_1-price_year-${String(at)}`,
      ],
    });
    expect(audited).toMatchObject([
      { action: 'billing_interval_changed', summary: { plan_key: 'team', interval: 'year' } },
    ]);
  });

  it('REQ-771: a retried change whose first try landed answers done again without a second charge', async () => {
    const at = NOW_MS / 1000 - 30;
    const { service, calls, audited } = setup(LIVE, undefined, { live: YEAR });
    expect(await service.change('team', 'year', at, log, TEST_SOURCE)).toEqual({
      ok: true,
      value: null,
    });
    expect(calls.map((c) => c.method)).toEqual(['getSubscription']);
    expect(audited).toEqual([]);
  });

  it('REQ-771: change refuses a past-due org before calling Stripe', async () => {
    const { service, calls } = setup({ ...LIVE, status: 'past_due' });
    const res = await service.change('team', 'year', NOW_MS / 1000, log, TEST_SOURCE);
    expect(res.ok ? null : res.error.message).toMatch(/failed invoice/);
    expect(calls).toEqual([]);
  });

  it('REQ-771: a declined payment leaves the switch pending: refused, audited as pending, not as changed', async () => {
    const { service, audited } = setup(LIVE, undefined, { pending: true });
    const res = await service.change('team', 'year', NOW_MS / 1000, log, TEST_SOURCE);
    expect(res.ok ? null : res.error.message).toMatch(/didn't go through/);
    expect(audited).toMatchObject([{ action: 'billing_interval_change_pending' }]);
  });

  it('REQ-771: a configured price that bills another interval in Stripe fails loudly instead of selling it', async () => {
    const { service } = setup({}, undefined, { wrongInterval: true });
    await expect(service.prices(log)).rejects.toThrow(/bills every month/);
    const change = setup(LIVE, undefined, { wrongInterval: true });
    await expect(
      change.service.change('team', 'year', NOW_MS / 1000, log, TEST_SOURCE),
    ).rejects.toThrow(/bills every month/);
    expect(change.calls.some((c) => c.method === 'changePrice')).toBe(false);
  });

  it('REQ-771: prices are read again after 10 minutes, and a failed read is not kept', async () => {
    let t = NOW_MS;
    const { service, calls } = setup({}, undefined, { now: () => t, priceFails: 1 });
    await expect(service.prices(log)).rejects.toThrow('stripe 503');
    await service.prices(log);
    const reads = () => calls.filter((c) => c.method === 'getPrice').length;
    // The failed monthly read is asked again; the yearly one, read fine, is kept.
    expect(reads()).toBe(3);
    await service.prices(log);
    expect(reads()).toBe(3);
    t += PRICE_CACHE_MS + 1;
    await service.prices(log);
    expect(reads()).toBe(5);
  });

  it('REQ-771: checkout refuses a configured price whose Stripe interval differs, before any customer or session', async () => {
    const { service, calls, audited } = setup({}, undefined, { wrongInterval: true });
    await expect(service.checkout('team', log, TEST_SOURCE, 'year')).rejects.toThrow(
      /bills every month/,
    );
    expect(calls.map((c) => c.method)).toEqual(['getPrice']);
    expect(audited).toEqual([]);
  });

  it('REQ-771: a subscription on a price Relay no longer lists is changed in the portal, not here', async () => {
    const legacy = { ...MONTH, id: 'price_legacy' };
    const { service, calls } = setup(LIVE, undefined, { live: legacy });
    const res = await service.preview('team', 'month', log);
    expect(res.ok ? null : res.error.message).toMatch(/no longer offers/);
    const change = await service.change('team', 'year', NOW_MS / 1000, log, TEST_SOURCE);
    expect(change.ok ? null : change.error.message).toMatch(/no longer offers/);
    expect(calls.every((c) => c.method === 'getSubscription')).toBe(true);
  });

  it('REQ-771: a late retry of a change that landed still answers done', async () => {
    const { service } = setup(LIVE, undefined, { live: YEAR });
    const late = NOW_MS / 1000 - PRORATION_MAX_AGE_SECONDS - 600;
    expect(await service.change('team', 'year', late, log, TEST_SOURCE)).toEqual({
      ok: true,
      value: null,
    });
  });

  it('REQ-771: a price interval mismatch is logged at error level with the price and both intervals', async () => {
    const lines: string[] = [];
    const spy = pino({ level: 'error' }, { write: (l: string) => void lines.push(l) });
    const { service } = setup({}, undefined, { wrongInterval: true });
    await expect(service.prices(spy)).rejects.toThrow(/bills every month/);
    const Logged = z.object({
      level: z.number(),
      msg: z.string(),
      price_id: z.string(),
      interval: z.string(),
      stripe_interval: z.string(),
    });
    const logged = lines.map((l) => Logged.parse(JSON.parse(l)));
    expect(logged).toContainEqual(
      expect.objectContaining({
        level: 50,
        msg: 'billing price interval mismatch',
        price_id: 'price_year',
        interval: 'year',
        stripe_interval: 'month',
      }),
    );
  });

  it('REQ-771: a preview older than 15 minutes, or from the future, must be taken again', async () => {
    for (const at of [NOW_MS / 1000 - PRORATION_MAX_AGE_SECONDS - 1, NOW_MS / 1000 + 5]) {
      const { service, calls } = setup(LIVE);
      const res = await service.change('team', 'year', at, log, TEST_SOURCE);
      expect(res.ok ? null : res.error.message).toMatch(/preview the change again/);
      expect(calls.map((c) => c.method)).toEqual(['getSubscription']);
    }
  });

  it('REQ-771: a Stripe failure in the change propagates and nothing is audited', async () => {
    const { service, audited } = setup(LIVE, new Error('stripe 402'));
    await expect(service.change('team', 'year', NOW_MS / 1000, log, TEST_SOURCE)).rejects.toThrow(
      'stripe 402',
    );
    expect(audited).toEqual([]);
  });
});
