import { catalogPlan, SELF_SERVE_PLAN_KEYS } from '@relay/engine';
import type { BillingOutcome, BillingRepository, BillingStatus } from '@relay/db';
import { z } from 'zod';
import { verifyVendorSignature, type VendorHeaders } from '../lib/vendor-signatures.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

const SUBSCRIPTION_EVENTS = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
]);

const Subscription = z.object({
  id: z.string().regex(/^sub_[A-Za-z0-9]{1,250}$/),
  customer: z.string().regex(/^cus_[A-Za-z0-9]{1,250}$/),
  status: z.string().max(40),
  metadata: z.record(z.string(), z.string()).default({}),
});

const StripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]{1,250}$/),
  type: z.string().min(1).max(100),
  // Bounded so a signed but absurd timestamp is a 400, not an Invalid Date.
  created: z.number().int().positive().max(4_102_444_800),
  data: z.object({ object: z.unknown() }),
});

/** Stripe's subscription statuses folded into the four Relay keeps (REQ-771, D-2075). */
export function billingStatusOf(stripeStatus: string): BillingStatus {
  switch (stripeStatus) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      // incomplete, paused and anything newer: no paid plan yet, and nothing to hold against.
      return 'none';
  }
}

export type StripeWebhookOutcome = BillingOutcome | 'ignored';

export interface StripeWebhookService {
  handle(
    rawBody: string,
    headers: VendorHeaders,
    nowSeconds: number,
    log: Logger,
  ): Promise<Result<{ readonly outcome: StripeWebhookOutcome }>>;
}

/**
 * Stripe's webhook (REQ-771 part two). The signature is checked first with the REQ-469 verifier;
 * then only subscription events change anything. A paid plan comes from the subscription's
 * `plan_key` metadata, which Relay's own Checkout set; a cancelled subscription drops to free.
 */
export function createStripeWebhookService(deps: {
  readonly billing: BillingRepository;
  /** STRIPE_WEBHOOK_SECRET, comma-separated during a rotation. */
  readonly secrets: readonly string[];
}): StripeWebhookService {
  return {
    async handle(rawBody, headers, nowSeconds, log) {
      const check = verifyVendorSignature('stripe', headers, rawBody, deps.secrets, nowSeconds);
      if (!check.ok) {
        return check.reason === 'missing'
          ? fail('webhook_signature_missing', 'A Stripe webhook needs a Stripe-Signature header')
          : fail(
              'webhook_signature_invalid',
              'The Stripe signature does not match, or its timestamp is over 5 minutes off',
            );
      }
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return fail('invalid_request', 'The Stripe event is not JSON');
      }
      const event = StripeEvent.safeParse(body);
      if (!event.success) return fail('invalid_request', 'Not a Stripe event');
      const e = event.data;
      if (!SUBSCRIPTION_EVENTS.has(e.type)) return ok({ outcome: 'ignored' });
      const sub = Subscription.safeParse(e.data.object);
      if (!sub.success) return fail('invalid_request', 'Not a Stripe subscription');
      const orgId = sub.data.metadata['org_id'];
      if (orgId === undefined) {
        // A subscription made outside Relay's Checkout; nothing here to attach it to.
        log.warn({ stripe_event: e.id }, 'stripe subscription without an org_id; ignored');
        return ok({ outcome: 'ignored' });
      }
      const status =
        e.type === 'customer.subscription.deleted' ? 'canceled' : billingStatusOf(sub.data.status);
      const planKey = sub.data.metadata['plan_key'];
      const plan =
        status === 'canceled'
          ? catalogPlan('free')
          : status === 'active' && planKey !== undefined && SELF_SERVE_PLAN_KEYS.includes(planKey)
            ? catalogPlan(planKey)
            : null;
      const outcome = await deps.billing.apply({
        eventId: e.id,
        type: e.type,
        created: new Date(e.created * 1_000),
        orgId,
        customerId: sub.data.customer,
        subscriptionId: sub.data.id,
        status,
        plan: plan === null ? null : { key: plan.planKey, limits: plan.limits },
      });
      log.info({ stripe_event: e.id, org_id: orgId, status, outcome }, 'stripe event handled');
      return ok({ outcome });
    },
  };
}
