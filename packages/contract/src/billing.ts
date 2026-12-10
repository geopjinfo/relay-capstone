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

/** Starting a subscription: only self-serve paid plans can be bought (REQ-770). */
export const BillingCheckoutRequest = z.strictObject({ plan_key: z.enum(['team']) });
export type BillingCheckoutRequest = z.infer<typeof BillingCheckoutRequest>;

/** A Stripe-hosted page to send the browser to; it expires, so it is never stored. */
export const BillingRedirect = z.object({ url: z.url() });
export type BillingRedirect = z.infer<typeof BillingRedirect>;
