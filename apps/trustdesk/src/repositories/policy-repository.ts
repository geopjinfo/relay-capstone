import type pg from 'pg';
import { z } from 'zod';
import { Order } from '../domain/dataset.js';
import type { PolicyRepository } from '../services/ports.js';
import { ORDER_COLS } from './ticket-repository.js';

const Rule = z.object({
  rule_id: z.string(),
  kind: z.enum(['return_window', 'final_sale']),
  category: z.string().nullable(),
  window_days: z.number().int().positive().nullable(),
  doc_id: z.string(),
});
const Chunk = z.object({ chunk_id: z.string(), doc_id: z.string(), text: z.string() });

export function createPolicyRepository(pool: pg.Pool): PolicyRepository {
  return {
    async returnRules() {
      const res = await pool.query(
        `SELECT rule_id, kind, category, window_days, doc_id FROM trustdesk.policy_rules
         ORDER BY rule_id`,
      );
      return z.array(Rule).parse(res.rows);
    },

    async order(orderId) {
      const res = await pool.query(
        `SELECT ${ORDER_COLS} FROM trustdesk.orders WHERE order_id = $1`,
        [orderId],
      );
      return res.rows[0] === undefined ? null : Order.parse(res.rows[0]);
    },

    async chunkTexts(ids) {
      if (ids.length === 0) return new Map<string, string>();
      const res = await pool.query(
        `SELECT chunk_id, doc_id, text FROM trustdesk.kb_chunks WHERE chunk_id = ANY($1::text[])`,
        [ids],
      );
      return new Map(
        z
          .array(Chunk)
          .parse(res.rows)
          .map((c) => [c.chunk_id, c.text]),
      );
    },
  };
}
