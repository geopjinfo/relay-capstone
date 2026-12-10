import { z } from 'zod';
import { Timestamp } from './common.js';

/** What Relay did with a verified Stripe event (REQ-771); Stripe only reads the status code. */
export const BillingWebhookAck = z.object({
  outcome: z.enum([
    'applied',
    'duplicate',
    'stale',
    'superseded',
    'mismatch',
    'unknown_org',
    'ignored',
  ]),
});
export type BillingWebhookAck = z.infer<typeof BillingWebhookAck>;

/** The org's billing as Stripe last reported it (REQ-771). */
export const BillingState = z.object({
  status: z.enum(['none', 'active', 'past_due', 'canceled']),
  past_due_since: Timestamp.nullable(),
  has_customer: z.boolean().describe('Whether the Customer Portal is available'),
});
export type BillingState = z.infer<typeof BillingState>;

/** How often a paid plan is billed (REQ-771 part four). */
export const BillingInterval = z.enum(['month', 'year']);
export type BillingInterval = z.infer<typeof BillingInterval>;

/** Starting a subscription: only self-serve paid plans can be bought (REQ-770), monthly unless asked. */
export const BillingCheckoutRequest = z.strictObject({
  plan_key: z.enum(['team']),
  interval: BillingInterval.default('month'),
});
// The request as sent: `interval` may be left out.
export type BillingCheckoutRequest = z.input<typeof BillingCheckoutRequest>;

/** A Stripe-hosted page to send the browser to; it expires, so it is never stored. */
export const BillingRedirect = z.object({ url: z.url() });
export type BillingRedirect = z.infer<typeof BillingRedirect>;

/** One price a self-serve plan sells at, as Stripe holds it (smallest currency unit). */
export const BillingPrice = z.object({
  plan_key: z.enum(['team']),
  interval: BillingInterval,
  amount: z.number().int().nonnegative(),
  currency: z.string().describe('ISO 4217, lowercase, as Stripe writes it'),
});
export type BillingPrice = z.infer<typeof BillingPrice>;

/** `GET /billing/prices`: what the toggle offers, and the interval the live subscription bills. */
export const BillingPrices = z.object({
  prices: z.array(BillingPrice),
  current_interval: BillingInterval.nullable().describe(
    'Null without a live subscription, or when it bills a price Relay does not list',
  ),
});
export type BillingPrices = z.infer<typeof BillingPrices>;

/** `POST /billing/preview`: what choosing this plan and interval would charge now. */
export const BillingPreviewRequest = z.strictObject({
  plan_key: z.enum(['team']),
  interval: BillingInterval,
});
export type BillingPreviewRequest = z.infer<typeof BillingPreviewRequest>;

/**
 * `checkout`: a new subscription, paid in full at Stripe Checkout. `change`: the live
 * subscription moves to the other interval now, with `credit` (zero or less) for the unused
 * time and `amount_due` charged at once; send `proration_date` back to `POST /billing/change`.
 */
export const BillingPreview = z.object({
  mode: z.enum(['checkout', 'change']),
  amount_due: z.number().int(),
  credit: z.number().int().nonpositive(),
  currency: z.string(),
  proration_date: z.number().int().positive().nullable(),
});
export type BillingPreview = z.infer<typeof BillingPreview>;

/** `POST /billing/change`: apply a previewed interval change, at the previewed proration time. */
export const BillingChangeRequest = z.strictObject({
  plan_key: z.enum(['team']),
  interval: BillingInterval,
  proration_date: z.number().int().positive(),
});
export type BillingChangeRequest = z.infer<typeof BillingChangeRequest>;
