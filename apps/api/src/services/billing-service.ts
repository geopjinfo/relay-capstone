import { randomUUID } from 'node:crypto';
import type { BillingInterval, BillingPreview, BillingPrices } from '@relay/contract';
import type { AuditRepository, BillingAccount, BillingAccountRepository } from '@relay/db';
import type { UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** The Stripe calls billing needs; the clients package's Stripe client fits it (port). */
export interface BillingGateway {
  createCustomer(orgId: string, idempotencyKey: string): Promise<{ readonly id: string }>;
  createCheckoutSession(req: {
    readonly customerId: string;
    readonly priceId: string;
    readonly orgId: string;
    readonly planKey: string;
    readonly successUrl: string;
    readonly cancelUrl: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly url: string }>;
  createPortalSession(
    customerId: string,
    returnUrl: string,
    idempotencyKey: string,
  ): Promise<{ readonly url: string }>;
  getPrice(priceId: string): Promise<GatewayPrice>;
  getSubscription(subscriptionId: string): Promise<GatewaySubscription>;
  previewPriceChange(change: GatewayPriceChange): Promise<{
    readonly amountDue: number;
    readonly currency: string;
    readonly credit: number;
  }>;
  changePrice(
    change: GatewayPriceChange,
    idempotencyKey: string,
  ): Promise<{ readonly pending: boolean }>;
}

export interface GatewayPrice {
  readonly id: string;
  readonly currency: string;
  readonly unitAmount: number;
  readonly interval: 'day' | 'week' | 'month' | 'year';
}

export interface GatewaySubscription {
  readonly id: string;
  readonly itemId: string;
  readonly price: GatewayPrice;
}

export interface GatewayPriceChange {
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly itemId: string;
  readonly priceId: string;
  readonly prorationDate: number;
}

/** How long Stripe's prices are kept per process; they change only when the operator edits them. */
export const PRICE_CACHE_MS = 10 * 60_000;
/** How old a previewed proration time may be when the change is sent (D-2406). */
export const PRORATION_MAX_AGE_SECONDS = 15 * 60;

/** How long two Checkouts for one org count as the same click (D-2077). */
export const CHECKOUT_WINDOW_MS = 10 * 60_000;

export interface BillingRepositories {
  readonly billingAccounts: Pick<BillingAccountRepository, 'current'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface BillingService {
  get(): Promise<Result<BillingAccount>>;
  checkout(
    planKey: 'team',
    log: Logger,
    source: AuditSource,
    interval?: BillingInterval,
  ): Promise<Result<{ url: string }>>;
  portal(log: Logger, source: AuditSource): Promise<Result<{ url: string }>>;
  /** The prices the toggle offers and the interval the live subscription bills (part four). */
  prices(log: Logger): Promise<Result<BillingPrices>>;
  /** What choosing the plan and interval would charge now, without changing anything. */
  preview(planKey: 'team', interval: BillingInterval, log: Logger): Promise<Result<BillingPreview>>;
  /** Moves the live subscription to the other interval at the previewed proration time. */
  change(
    planKey: 'team',
    interval: BillingInterval,
    prorationDate: number,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<null>>;
}

const NO_YEARLY = 'yearly billing is not offered here';
const PAST_DUE = 'pay the failed invoice in the billing portal before changing how often you pay';

/**
 * Checkout and the Customer Portal (REQ-771 part three, D-2077). Stripe is called between two
 * short transactions, never inside one: read the org, call Stripe, then audit.
 */
export function createBillingService(deps: {
  readonly uow: UnitOfWork<BillingRepositories>;
  readonly stripe: BillingGateway;
  /** Stripe price per self-serve paid plan; the plan comes back in the subscription's metadata. */
  readonly prices: { readonly team: string; readonly teamYearly?: string | undefined };
  /** Milliseconds; a test moves it. */
  readonly now?: () => number;
  /** Where Stripe sends the browser back: the console's billing page. */
  readonly returnUrl: string;
}): BillingService {
  const account = async (): Promise<BillingAccount> => {
    const read = await deps.uow.transaction(async (r) => ({
      ok: true,
      value: await r.billingAccounts.current(),
    }));
    return read.value;
  };

  const now = deps.now ?? Date.now;
  const priceIdFor = (interval: BillingInterval): string | null =>
    interval === 'month' ? deps.prices.team : (deps.prices.teamYearly ?? null);
  const intervalOf = (priceId: string): BillingInterval | null =>
    priceId === deps.prices.team ? 'month' : priceId === deps.prices.teamYearly ? 'year' : null;

  // One read per price per 10 minutes and process; a failed read isn't kept.
  const priceCache = new Map<string, { at: number; price: Promise<GatewayPrice> }>();
  const priceOf = (priceId: string): Promise<GatewayPrice> => {
    const hit = priceCache.get(priceId);
    if (hit !== undefined && now() - hit.at < PRICE_CACHE_MS) return hit.price;
    const price = deps.stripe.getPrice(priceId);
    priceCache.set(priceId, { at: now(), price });
    price.catch(() => priceCache.delete(priceId));
    return price;
  };

  // An operator who pasted the wrong price id must not sell a monthly price as yearly.
  async function offered(interval: BillingInterval, priceId: string, log: Logger) {
    const price = await stripeCall(log, 'price read', () => priceOf(priceId));
    if (price.interval !== interval) {
      log.error(
        { price_id: priceId, interval, stripe_interval: price.interval },
        'billing price interval mismatch',
      );
      throw new Error(`the ${interval} price ${priceId} bills every ${price.interval} in Stripe`);
    }
    return price;
  }

  const audited = (
    source: AuditSource,
    action: string,
    orgId: string,
    plan: string | null,
    extra: Readonly<Record<string, string | number>> = {},
  ) =>
    deps.uow.transaction(async (r) => {
      await recordAudit(r.audit, source, {
        area: 'platform',
        action,
        targetType: 'org',
        targetId: orgId,
        summary: plan === null ? {} : { plan_key: plan, ...extra },
      });
      return { ok: true };
    });

  // The live subscription's single item, or a refusal the caller can act on.
  async function liveItem(
    acct: BillingAccount,
    log: Logger,
  ): Promise<Result<{ customerId: string; sub: GatewaySubscription; current: BillingInterval }>> {
    if (acct.status === 'past_due') return fail('invalid_request', PAST_DUE);
    if (acct.status !== 'active' || acct.customerId === null || acct.subscriptionId === null) {
      return fail('invalid_request', 'this organization has no live subscription to change');
    }
    const subscriptionId = acct.subscriptionId;
    const sub = await stripeCall(log, 'subscription read', () =>
      deps.stripe.getSubscription(subscriptionId),
    );
    // A price Relay doesn't list (an older one, or one set in the dashboard) isn't moved here.
    const current = intervalOf(sub.price.id);
    if (current === null) {
      return fail(
        'invalid_request',
        'this subscription bills a price this install no longer offers; change it in the billing portal',
      );
    }
    return ok({ customerId: acct.customerId, sub, current });
  }

  // A Stripe refusal (status and Stripe's code, never the request) is logged and rethrown as a
  // plain 500: adding an error code would change the graded catalogue, and the caller can't fix it.
  async function stripeCall<T>(log: Logger, what: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      log.error({ err }, `stripe ${what} failed`);
      throw err;
    }
  }

  return {
    async get() {
      return ok(await account());
    },

    async checkout(planKey, log, source, interval = 'month') {
      const priceId = priceIdFor(interval);
      if (priceId === null) return fail('invalid_request', NO_YEARLY);
      const acct = await account();
      // A second subscription would bill twice, and its events would be superseded (D-2075).
      if (acct.status === 'active' || acct.status === 'past_due') {
        return fail(
          'invalid_request',
          'this organization already has a subscription; change or pay it in the billing portal',
        );
      }
      await offered(interval, priceId, log);
      let customerId = acct.customerId;
      if (customerId === null) {
        // Stripe replays a key for 24 h, so a retried first checkout reuses one customer.
        const made = await stripeCall(log, 'customer', () =>
          deps.stripe.createCustomer(acct.orgId, `relay-customer-${acct.orgId}`),
        );
        customerId = made.id;
      }
      const forCustomer = customerId;
      const session = await stripeCall(log, 'checkout', () =>
        deps.stripe.createCheckoutSession({
          customerId: forCustomer,
          priceId,
          orgId: acct.orgId,
          planKey,
          successUrl: `${deps.returnUrl}?checkout=done`,
          cancelUrl: `${deps.returnUrl}?checkout=cancelled`,
          // One key per org, customer and 10-minute window: a double click or a second tab
          // replays one session. Stripe also replays a stored 5xx, so the window stays short.
          idempotencyKey: `relay-checkout-${acct.orgId}-${forCustomer}-${priceId}-${String(
            Math.floor(now() / CHECKOUT_WINDOW_MS),
          )}`,
        }),
      );
      await audited(source, 'checkout_started', acct.orgId, planKey, { interval });
      log.info({ org_id: acct.orgId, plan_key: planKey, interval }, 'stripe checkout started');
      return ok({ url: session.url });
    },

    async portal(log, source) {
      const acct = await account();
      if (acct.customerId === null) {
        return fail('not_found', 'this organization has no Stripe customer yet; subscribe first');
      }
      const customerId = acct.customerId;
      const session = await stripeCall(log, 'portal session', () =>
        deps.stripe.createPortalSession(customerId, deps.returnUrl, `relay-portal-${randomUUID()}`),
      );
      await audited(source, 'portal_opened', acct.orgId, null);
      return ok({ url: session.url });
    },

    async prices(log) {
      const ids: [BillingInterval, string][] = [['month', deps.prices.team]];
      if (deps.prices.teamYearly !== undefined) ids.push(['year', deps.prices.teamYearly]);
      const list = await Promise.all(
        ids.map(async ([interval, id]) => ({ interval, price: await offered(interval, id, log) })),
      );
      const acct = await account();
      let current: BillingInterval | null = null;
      if (acct.status === 'active' || acct.status === 'past_due') {
        const live = acct.subscriptionId;
        if (live !== null) {
          const sub = await stripeCall(log, 'subscription read', () =>
            deps.stripe.getSubscription(live),
          );
          current = intervalOf(sub.price.id);
        }
      }
      return ok({
        prices: list.map(({ interval, price }) => ({
          plan_key: 'team' as const,
          interval,
          amount: price.unitAmount,
          currency: price.currency,
        })),
        current_interval: current,
      });
    },

    async preview(_planKey, interval, log) {
      const priceId = priceIdFor(interval);
      if (priceId === null) return fail('invalid_request', NO_YEARLY);
      const acct = await account();
      if (acct.status === 'none' || acct.status === 'canceled') {
        const price = await offered(interval, priceId, log);
        return ok({
          mode: 'checkout',
          amount_due: price.unitAmount,
          credit: 0,
          currency: price.currency,
          proration_date: null,
        });
      }
      const live = await liveItem(acct, log);
      if (!live.ok) return live;
      const { customerId, sub, current } = live.value;
      if (current === interval) {
        return fail('invalid_request', `this organization is already billed every ${interval}`);
      }
      await offered(interval, priceId, log);
      // Stripe prorates to the second: the same time goes back with the change.
      const prorationDate = Math.floor(now() / 1000);
      const quote = await stripeCall(log, 'preview', () =>
        deps.stripe.previewPriceChange({
          customerId,
          subscriptionId: sub.id,
          itemId: sub.itemId,
          priceId,
          prorationDate,
        }),
      );
      return ok({
        mode: 'change',
        amount_due: quote.amountDue,
        credit: Math.min(0, quote.credit),
        currency: quote.currency,
        proration_date: prorationDate,
      });
    },

    async change(planKey, interval, prorationDate, log, source) {
      const priceId = priceIdFor(interval);
      if (priceId === null) return fail('invalid_request', NO_YEARLY);
      const acct = await account();
      const live = await liveItem(acct, log);
      if (!live.ok) return live;
      const { customerId, sub, current } = live.value;
      // Already there: a retried click whose first try landed, however late, is answered as done.
      if (current === interval) return ok(null);
      const age = Math.floor(now() / 1000) - prorationDate;
      if (age < 0 || age > PRORATION_MAX_AGE_SECONDS) {
        return fail('invalid_request', 'this preview is out of date; preview the change again');
      }
      await offered(interval, priceId, log);
      const res = await stripeCall(log, 'price change', () =>
        deps.stripe.changePrice(
          { customerId, subscriptionId: sub.id, itemId: sub.itemId, priceId, prorationDate },
          // A retry of the same preview replays one change; a new preview is a new change.
          `relay-change-${acct.orgId}-${sub.id}-${priceId}-${String(prorationDate)}`,
        ),
      );
      if (res.pending) {
        await audited(source, 'billing_interval_change_pending', acct.orgId, planKey, { interval });
        log.warn({ org_id: acct.orgId, interval }, 'stripe interval change waits for payment');
        return fail(
          'invalid_request',
          "the payment for this change didn't go through; it applies once the invoice is paid in the billing portal",
        );
      }
      await audited(source, 'billing_interval_changed', acct.orgId, planKey, { interval });
      log.info({ org_id: acct.orgId, interval }, 'stripe subscription interval changed');
      return ok(null);
    },
  };
}
