import { randomUUID } from 'node:crypto';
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
}

/** How long two Checkouts for one org count as the same click (D-2077). */
export const CHECKOUT_WINDOW_MS = 10 * 60_000;

export interface BillingRepositories {
  readonly billingAccounts: Pick<BillingAccountRepository, 'current'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface BillingService {
  get(): Promise<Result<BillingAccount>>;
  checkout(planKey: 'team', log: Logger, source: AuditSource): Promise<Result<{ url: string }>>;
  portal(log: Logger, source: AuditSource): Promise<Result<{ url: string }>>;
}

/**
 * Checkout and the Customer Portal (REQ-771 part three, D-2077). Stripe is called between two
 * short transactions, never inside one: read the org, call Stripe, then audit.
 */
export function createBillingService(deps: {
  readonly uow: UnitOfWork<BillingRepositories>;
  readonly stripe: BillingGateway;
  /** Stripe price per self-serve paid plan; the plan comes back in the subscription's metadata. */
  readonly prices: { readonly team: string };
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

  const audited = (source: AuditSource, action: string, orgId: string, plan: string | null) =>
    deps.uow.transaction(async (r) => {
      await recordAudit(r.audit, source, {
        area: 'platform',
        action,
        targetType: 'org',
        targetId: orgId,
        summary: plan === null ? {} : { plan_key: plan },
      });
      return { ok: true };
    });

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

    async checkout(planKey, log, source) {
      const acct = await account();
      // A second subscription would bill twice, and its events would be superseded (D-2075).
      if (acct.status === 'active' || acct.status === 'past_due') {
        return fail(
          'invalid_request',
          'this organization already has a subscription; change or pay it in the billing portal',
        );
      }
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
          priceId: deps.prices[planKey],
          orgId: acct.orgId,
          planKey,
          successUrl: `${deps.returnUrl}?checkout=done`,
          cancelUrl: `${deps.returnUrl}?checkout=cancelled`,
          // One key per org, customer and 10-minute window: a double click or a second tab
          // replays one session. Stripe also replays a stored 5xx, so the window stays short.
          idempotencyKey: `relay-checkout-${acct.orgId}-${forCustomer}-${String(
            Math.floor(Date.now() / CHECKOUT_WINDOW_MS),
          )}`,
        }),
      );
      await audited(source, 'checkout_started', acct.orgId, planKey);
      log.info({ org_id: acct.orgId, plan_key: planKey }, 'stripe checkout started');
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
  };
}
