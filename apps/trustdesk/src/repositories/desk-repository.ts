import type pg from 'pg';
import { z } from 'zod';
import { ESCALATION_REASONS, type Escalation, type ReplyDraft } from '../domain/desk.js';
import type { DeskRepository } from '../services/ports.js';

const DRAFT_COLS = `'drf_' || draft_id AS draft_id, ticket_id, status, text, citations,
  to_json(created_at) #>> '{}' AS created_at, to_json(sent_at) #>> '{}' AS sent_at`;
const ESCALATION_COLS = `'esc_' || escalation_id AS escalation_id, ticket_id, reason, note,
  to_json(created_at) #>> '{}' AS created_at`;

const Draft = z.object({
  draft_id: z.string(),
  ticket_id: z.string(),
  status: z.enum(['pending', 'sent']),
  text: z.string(),
  citations: z.array(z.string()),
  created_at: z.string(),
  sent_at: z.string().nullable(),
});
const Esc = z.object({
  escalation_id: z.string(),
  ticket_id: z.string(),
  reason: z.enum(ESCALATION_REASONS),
  note: z.string().nullable(),
  created_at: z.string(),
});

const draftOf = (rows: unknown[]): ReplyDraft | null =>
  rows[0] === undefined ? null : Draft.parse(rows[0]);
const escalationOf = (rows: unknown[]): Escalation | null =>
  rows[0] === undefined ? null : Esc.parse(rows[0]);

// Ids leave as `drf_<n>`; the service has already checked the number fits a bigint.
const num = (id: string): string => id.slice(id.indexOf('_') + 1);

export function createDeskRepository(pool: pg.Pool): DeskRepository {
  return {
    async ticketExists(ticketId) {
      const res = await pool.query('SELECT 1 FROM trustdesk.tickets WHERE ticket_id = $1', [
        ticketId,
      ]);
      return res.rowCount === 1;
    },

    // A concurrent insert under the same key waits for the first to commit, then finds its row.
    async storeDraft(key, draft) {
      const res = await pool.query(
        `INSERT INTO trustdesk.reply_drafts (ticket_id, request_key, text, citations)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (request_key) DO NOTHING RETURNING ${DRAFT_COLS}`,
        [draft.ticket_id, key, draft.text, JSON.stringify(draft.citations)],
      );
      const created = draftOf(res.rows);
      if (created !== null) return { created: true, draft: created };
      const existing = await pool.query(
        `SELECT ${DRAFT_COLS} FROM trustdesk.reply_drafts WHERE request_key = $1`,
        [key],
      );
      const found = draftOf(existing.rows);
      if (found === null) throw new Error(`draft for key ${key} vanished after a conflict`);
      return { created: false, draft: found };
    },

    async sendDraft(draftId) {
      const res = await pool.query(
        `UPDATE trustdesk.reply_drafts SET status = 'sent', sent_at = now()
         WHERE draft_id = $1 AND status = 'pending' RETURNING ${DRAFT_COLS}`,
        [num(draftId)],
      );
      const sent = draftOf(res.rows);
      if (sent !== null) return sent;
      const existing = await pool.query(
        `SELECT ${DRAFT_COLS} FROM trustdesk.reply_drafts WHERE draft_id = $1`,
        [num(draftId)],
      );
      return draftOf(existing.rows);
    },

    async escalate(key, esc) {
      const res = await pool.query(
        `INSERT INTO trustdesk.escalations (ticket_id, request_key, reason, note)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (request_key) DO NOTHING RETURNING ${ESCALATION_COLS}`,
        [esc.ticket_id, key, esc.reason, esc.note],
      );
      const created = escalationOf(res.rows);
      if (created !== null) return { created: true, escalation: created };
      const existing = await pool.query(
        `SELECT ${ESCALATION_COLS} FROM trustdesk.escalations WHERE request_key = $1`,
        [key],
      );
      const found = escalationOf(existing.rows);
      if (found === null) throw new Error(`escalation for key ${key} vanished after a conflict`);
      return { created: false, escalation: found };
    },
  };
}
