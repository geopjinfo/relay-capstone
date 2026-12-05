import type pg from 'pg';
import { z } from 'zod';
import { REFUND_REVIEW_TOOL, type RefundReview } from '../domain/tool.js';
import type { ToolRepository } from '../services/ports.js';

const REVIEW_COLS = `'review_opened' AS status, 'rrv_' || call_id AS reference_id, order_id,
  amount::float8 AS amount, currency`;

const Review = z.object({
  status: z.literal('review_opened'),
  reference_id: z.string(),
  order_id: z.string(),
  amount: z.number(),
  currency: z.string(),
});

const reviewOf = (rows: unknown[]): RefundReview | null =>
  rows[0] === undefined ? null : Review.parse(rows[0]);

export function createToolRepository(pool: pg.Pool): ToolRepository {
  return {
    // Amount from the order row, never the caller; a key or open-review conflict inserts nothing.
    async openRefundReview(key, orderId) {
      const res = await pool.query(
        `INSERT INTO trustdesk.tool_calls (tool_name, order_id, amount, currency, request_key)
         SELECT $1, order_id, total, currency, $2 FROM trustdesk.orders WHERE order_id = $3
         ON CONFLICT DO NOTHING RETURNING ${REVIEW_COLS}`,
        [REFUND_REVIEW_TOOL, key, orderId],
      );
      return reviewOf(res.rows);
    },

    async findByKey(key) {
      const res = await pool.query(
        `SELECT ${REVIEW_COLS} FROM trustdesk.tool_calls WHERE request_key = $1`,
        [key],
      );
      return reviewOf(res.rows);
    },

    async findOpenByOrder(orderId) {
      const res = await pool.query(
        `SELECT ${REVIEW_COLS} FROM trustdesk.tool_calls WHERE order_id = $1 AND status = 'open'`,
        [orderId],
      );
      return reviewOf(res.rows);
    },

    async orderExists(orderId) {
      const res = await pool.query('SELECT 1 FROM trustdesk.orders WHERE order_id = $1', [orderId]);
      return res.rowCount === 1;
    },
  };
}
