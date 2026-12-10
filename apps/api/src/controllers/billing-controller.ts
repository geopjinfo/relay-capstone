import type {
  BillingChangeRequest,
  BillingCheckoutRequest,
  BillingPreview,
  BillingPreviewRequest,
  BillingPrices,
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
  prices(log: Logger): Promise<HttpResult<BillingPrices | ErrorBody>>;
  preview(
    body: BillingPreviewRequest,
    log: Logger,
  ): Promise<HttpResult<BillingPreview | ErrorBody>>;
  change(
    body: BillingChangeRequest,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<null | ErrorBody>>;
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
      const res = await service.checkout(body.plan_key, log, source, body.interval);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.startCheckout, body: res.value };
    },
    async portal(log, source) {
      const res = await service.portal(log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.openBillingPortal, body: res.value };
    },
    async prices(log) {
      const res = await service.prices(log);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getBillingPrices, body: res.value };
    },
    async preview(body, log) {
      const res = await service.preview(body.plan_key, body.interval, log);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.previewBillingChange, body: res.value };
    },
    async change(body, log, source) {
      const res = await service.change(
        body.plan_key,
        body.interval,
        body.proration_date,
        log,
        source,
      );
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.changeBillingInterval, body: null };
    },
  };
}
