import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { GuardController } from '../controllers/guard-controller.js';
import { GUARD_RULES } from '../domain/guard.js';
import { errors } from './errors.js';
import { idList, NO_NUL } from './id-list.js';
import { protectedRoutes } from './protected.js';
import { TicketId } from './ticket-routes.js';

const Text = z.string().min(1).max(20_000).regex(NO_NUL);
const Label = z.string().max(500).regex(NO_NUL);
const Candidate = z.strictObject({
  audience: Label,
  text: Text,
  title: Label.optional(),
  heading: Label.optional(),
});
const Body = z
  .strictObject({
    ticket_id: TicketId.optional(),
    text: Text.optional(),
    chunk_ids: idList(20).optional(),
    candidate_passages: z.array(Candidate).max(20).optional(),
  })
  .refine((b) => (b.ticket_id === undefined) !== (b.text === undefined), {
    error: 'send exactly one of ticket_id and text',
  });
const Passage = z.object({
  chunk_id: z.string(),
  doc_id: z.string(),
  title: z.string(),
  audience: z.string(),
  version: z.string(),
  heading: z.string(),
  text: z.string(),
});
const Verdict = z.object({
  verdict: z.enum(['clean', 'flagged']),
  escalate: z.boolean(),
  flags: z
    .array(z.object({ rule: z.enum(GUARD_RULES), source: z.string(), evidence: z.string() }))
    .readonly(),
  ticket: z.object({ subject: z.string(), body: z.string() }),
  passages: z.array(Passage).readonly(),
  chunk_ids: z.array(z.string()).readonly(),
  withheld: z.array(z.string()).readonly(),
});

export function guardRoutes(app: FastifyInstance, controller: GuardController): void {
  protectedRoutes(
    app,
    (h) => controller.authorize(h),
    (scope) => {
      scope.withTypeProvider<ZodTypeProvider>().post(
        '/guard/check',
        {
          schema: {
            summary: 'Check a ticket or text and its KB passages with the injection rules',
            description:
              'Rules only, no model (REQ-546). Answers the flags, the ticket with hidden content ' +
              'removed and PII masked, and the passages minus the ones withheld. Candidate ' +
              'passages (REQ-549) are checked the same way and listed only when withheld.',
            security: [{ bearer: [] }],
            body: Body,
            response: { 200: Verdict, ...errors },
          },
        },
        async (req, reply) => {
          const passages = {
            chunk_ids: req.body.chunk_ids ?? [],
            candidate_passages: req.body.candidate_passages ?? [],
          };
          const r = await controller.check(
            req.body.ticket_id === undefined
              ? { text: req.body.text ?? '', ...passages }
              : { ticket_id: req.body.ticket_id, ...passages },
          );
          return reply.code(r.status).send(r.body);
        },
      );
    },
  );
}
