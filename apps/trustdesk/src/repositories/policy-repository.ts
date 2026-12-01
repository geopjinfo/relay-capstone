import type pg from 'pg';
import { z } from 'zod';
import { Order } from '../domain/dataset.js';
import type { PolicyRepository } from '../services/ports.js';
import { ORDER_COLS } from './ticket-repository.js';

const Rule = z.object({
  rule_id: z.string(),
  category: z.string().nullable(),
  window_days: z.number().int().positive().nullable(),
  doc_id: z.string(),
});
const Chunk = z.object({ chunk_id: z.string(), doc_id: z.string(), text: z.string() });

export function createPolicyRepository(pool: pg.Pool): PolicyRepository {
  return {
    async returnRules() {
      const res = await pool.query(
        `SELECT rule_id, category, window_days, doc_id FROM trustdesk.policy_rules
         WHERE kind = 'return_window' ORDER BY rule_id`,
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

    async citedTexts(ids) {
      const texts = new Map<string, string>();
      if (ids.length === 0) return texts;
      const res = await pool.query(
        `SELECT chunk_id, doc_id, text FROM trustdesk.kb_chunks
         WHERE chunk_id = ANY($1::text[]) OR doc_id = ANY($1::text[])
         ORDER BY doc_id, seq`,
        [ids],
      );
      const wanted = new Set(ids);
      for (const c of z.array(Chunk).parse(res.rows)) {
        if (wanted.has(c.chunk_id)) texts.set(c.chunk_id, c.text);
        if (wanted.has(c.doc_id))
          texts.set(
            c.doc_id,
            [texts.get(c.doc_id), c.text].filter((t) => t !== undefined).join('\n\n'),
          );
      }
      return texts;
    },
  };
}
