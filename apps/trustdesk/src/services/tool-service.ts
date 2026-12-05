import { TrustdeskError } from '../domain/errors.js';
import type { ToolOutcome } from '../domain/tool.js';
import type { ToolRepository } from '../domain/ports.js';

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
      // Starting a review that is already open changes nothing, so a re-run on the same ticket
      // still sends the reply its approver saw (D-1021).
      const open = await repo.findOpenByOrder(orderId);
      if (open !== null) return { review: open, replayed: false };
      if (!(await repo.orderExists(orderId))) {
        throw new TrustdeskError('order_not_found', `no order ${orderId}`);
      }
      throw new Error(`no review for ${orderId} after a conflict`);
    },
  };
}
