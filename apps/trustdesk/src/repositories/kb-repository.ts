import type pg from 'pg';
import { z } from 'zod';
import type { KbRepository } from '../services/ports.js';

const Hit = z.object({
  chunk_id: z.string(),
  doc_id: z.string(),
  title: z.string(),
  audience: z.string(),
  version: z.string(),
  heading: z.string(),
  text: z.string(),
  score: z.number(),
});

export function createKbRepository(pool: pg.Pool): KbRepository {
  return {
    async search(words, limit) {
      if (words.length === 0) return [];
      // Words are letters and digits only, joined with `or`, so any one of them can match and
      // websearch_to_tsquery has nothing else to parse. Ties go by document, then section order.
      const res = await pool.query(
        `WITH q AS (SELECT websearch_to_tsquery('english', $1) AS q)
         SELECT c.chunk_id, c.doc_id, d.title, d.audience, d.version, c.heading, c.text,
           ts_rank_cd(c.tsv, q.q)::float8 AS score
         FROM trustdesk.kb_chunks c JOIN trustdesk.kb_documents d USING (doc_id), q
         WHERE c.tsv @@ q.q
         ORDER BY score DESC, c.doc_id COLLATE "C", c.seq
         LIMIT $2`,
        [words.join(' or '), limit],
      );
      return z.array(Hit).parse(res.rows);
    },

    async chunks(ids) {
      if (ids.length === 0) return [];
      const res = await pool.query(
        `SELECT c.chunk_id, c.doc_id, d.title, d.audience, d.version, c.heading, c.text
         FROM unnest($1::text[]) WITH ORDINALITY AS want(chunk_id, n)
         JOIN trustdesk.kb_chunks c USING (chunk_id) JOIN trustdesk.kb_documents d USING (doc_id)
         ORDER BY want.n`,
        [ids],
      );
      return z.array(Hit.omit({ score: true })).parse(res.rows);
    },
  };
}
