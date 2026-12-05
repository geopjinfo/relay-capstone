import { TrustdeskError } from '../domain/errors.js';
import type { ToolOutcome } from '../domain/tool.js';
import type { ToolRepository } from './ports.js';

export interface ToolService {
  /** Opens a refund review once per Idempotency-Key (REQ-545). */
  startRefundReview(key: string, orderId: string): Promise<ToolOutcome>;
}

export function createToolService(repo: ToolRepository): ToolService {
  return {
    async startRefundReview(key, orderId) {
      const opened = await repo.openRefundReview(key, orderId);
      if (opened !== null) return { review: opened, replayed: false };
      const earlier = await repo.findByKey(key);
      if (earlier !== null) {
        if (earlier.order_id !== orderId) {
          throw new TrustdeskError(
            'idempotency_key_reused',
            `Idempotency-Key ${key} was already used for a different request`,
          );
        }
        return { review: earlier, replayed: true };
      }
      if (!(await repo.orderExists(orderId))) {
        throw new TrustdeskError('order_not_found', `no order ${orderId}`);
      }
      throw new TrustdeskError(
        'review_already_open',
        `order ${orderId} already has an open refund review`,
      );
    },
  };
}
