import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { DeskController } from '../controllers/desk-controller.js';
import { ESCALATION_REASONS } from '../domain/desk.js';
import { errors, writeErrors } from './errors.js';
import { idList, NO_NUL } from './id-list.js';
import { protectedRoutes } from './protected.js';
import { TicketId } from './ticket-routes.js';

// At most 18 digits, so the number always fits the bigint column.
const DraftId = z.string().regex(/^drf_[1-9]\d{0,17}$/);
const Draft = z.object({
  draft_id: DraftId,
  ticket_id: TicketId,
  status: z.enum(['pending', 'sent']),
  text: z.string(),
  citations: z.array(z.string()).readonly(),
  created_at: z.string(),
  sent_at: z.string().nullable(),
});
const Escalation = z.object({
  escalation_id: z.string(),
  ticket_id: TicketId,
  reason: z.enum(ESCALATION_REASONS),
  note: z.string().nullable(),
  created_at: z.string(),
});
// Relay sends `{run_id}:{step_seq}` on every non-GET step, the same on a retry (D-004).
const KeyHeader = z.object({ 'idempotency-key': z.string().min(1).max(200) });
const OnTicket = z.object({ ticketId: TicketId });
const auth = { security: [{ bearer: [] }] };

export function deskRoutes(app: FastifyInstance, controller: DeskController): void {
  protectedRoutes(
    app,
    (h) => controller.authorize(h),
    (scope) => {
      const typed = scope.withTypeProvider<ZodTypeProvider>();
      typed.post(
        '/tickets/:ticketId/drafts',
        {
          schema: {
            summary: 'Store a reply draft for a person to approve; once per Idempotency-Key',
            ...auth,
            params: OnTicket,
            headers: KeyHeader,
            body: z.object({
              text: z.string().min(1).max(20_000).regex(NO_NUL),
              citations: idList(50),
            }),
            response: { 200: Draft, ...writeErrors },
          },
        },
        async (req, reply) => {
          const r = await controller.storeDraft(req.headers['idempotency-key'], {
            ticket_id: req.params.ticketId,
            text: req.body.text,
            citations: req.body.citations,
          });
          return reply.code(r.status).send(r.body);
        },
      );
      typed.post(
        '/drafts/:draftId/send',
        {
          schema: {
            summary: 'Send an approved draft; sending a sent draft changes nothing',
            ...auth,
            params: z.object({ draftId: DraftId }),
            response: { 200: Draft, ...errors },
          },
        },
        async (req, reply) => {
          const r = await controller.sendDraft(req.params.draftId);
          return reply.code(r.status).send(r.body);
        },
      );
      typed.post(
        '/tickets/:ticketId/escalations',
        {
          schema: {
            summary: 'Hand a ticket to a person, with the reason; once per Idempotency-Key',
            ...auth,
            params: OnTicket,
            headers: KeyHeader,
            body: z.object({
              reason: z.enum(ESCALATION_REASONS),
              // A templated note can render empty; an escalation is the fallback, so that's no note.
              note: z.string().max(20_000).regex(NO_NUL).nullable().optional(),
            }),
            response: { 200: Escalation, ...writeErrors },
          },
        },
        async (req, reply) => {
          const r = await controller.escalate(req.headers['idempotency-key'], {
            ticket_id: req.params.ticketId,
            reason: req.body.reason,
            note: req.body.note === undefined || req.body.note === '' ? null : req.body.note,
          });
          return reply.code(r.status).send(r.body);
        },
      );
    },
  );
}
