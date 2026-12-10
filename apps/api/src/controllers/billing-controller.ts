import type {
  BillingCheckoutRequest,
  BillingRedirect,
  BillingState,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { BillingService } from '../services/billing-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** The org's Stripe billing (REQ-771 part three). */
export interface BillingController {
  get(): Promise<HttpResult<BillingState | ErrorBody>>;
  checkout(
    body: BillingCheckoutRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<BillingRedirect | ErrorBody>>;
  portal(log: Logger, source: AuditSource): Promise<HttpResult<BillingRedirect | ErrorBody>>;
}

export function createBillingController(service: BillingService): BillingController {
  return {
    async get() {
      const res = await service.get();
      if (!res.ok) return toErrorResult(res.error);
      const a = res.value;
      return {
        status: SUCCESS_STATUS.getBilling,
        body: {
          status: a.status,
          past_due_since: a.pastDueSince?.toISOString() ?? null,
          has_customer: a.customerId !== null,
        },
      };
    },
    async checkout(body, log, source) {
      const res = await service.checkout(body.plan_key, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.startCheckout, body: res.value };
    },
    async portal(log, source) {
      const res = await service.portal(log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.openBillingPortal, body: res.value };
    },
  };
}
