import { BillingWebhookAck, ErrorBody } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { rawBodyOf, STRIPE_WEBHOOK_PATH } from '../lib/raw-body.js';
import type { VendorHeaders } from '../lib/vendor-signatures.js';
import type { BillingWebhookController } from '../controllers/billing-webhook-controller.js';
import { sendResult } from './send-result.js';

// Subscription events are a few KiB; Stripe's largest objects stay well under this.
const BODY_LIMIT = 512 * 1024;

const header = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);

/**
 * Stripe's webhook endpoint (REQ-771 part two). Public, like `/hooks`: Stripe's signature is the
 * credential. Any 2xx tells Stripe to stop retrying, so a duplicate or stale event answers 200
 * too; a 5xx makes Stripe deliver again later.
 */
export function billingWebhookRoutes(deps: {
  readonly controller: BillingWebhookController;
  readonly now?: () => number;
}): RouteRegistrar {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1_000));
  return (app) => {
    app.post(
      STRIPE_WEBHOOK_PATH,
      {
        bodyLimit: BODY_LIMIT,
        schema: {
          tags: ['billing'],
          description:
            "Stripe's webhook for subscription events, signed with the endpoint's signing secret. " +
            'Keeps the org subscription status and plan; other event types are acknowledged and ignored.',
          response: {
            200: BillingWebhookAck,
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const sig = header(req.headers['stripe-signature']);
        const headers: VendorHeaders = sig === undefined ? {} : { 'stripe-signature': sig };
        return sendResult(
          reply,
          await deps.controller.stripe(rawBodyOf(req), headers, now(), req.log),
        );
      },
    );
  };
}
