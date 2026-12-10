import { z } from 'zod';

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
