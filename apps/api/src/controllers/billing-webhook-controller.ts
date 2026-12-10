import type { BillingWebhookAck, ErrorBody } from '@relay/contract';
import type { VendorHeaders } from '../lib/vendor-signatures.js';
import type { Logger } from '../observability/logger.js';
import type { StripeWebhookService } from '../services/stripe-webhook-service.js';
import { toErrorResult, type HttpResult } from './http-result.js';

export interface BillingWebhookController {
  stripe(
    rawBody: string,
    headers: VendorHeaders,
    nowSeconds: number,
    log: Logger,
  ): Promise<HttpResult<BillingWebhookAck | ErrorBody>>;
}

/** Stripe's webhook (REQ-771): any 2xx stops Stripe retrying, so every handled event is a 200. */
export function createBillingWebhookController(
  service: StripeWebhookService,
): BillingWebhookController {
  return {
    async stripe(rawBody, headers, nowSeconds, log) {
      const res = await service.handle(rawBody, headers, nowSeconds, log);
      return res.ok ? { status: 200, body: res.value } : toErrorResult(res.error);
    },
  };
}
