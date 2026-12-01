import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { KbController } from '../controllers/kb-controller.js';
import { errors } from './errors.js';
import { protectedRoutes } from './protected.js';
import { TicketId } from './ticket-routes.js';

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

export function kbRoutes(app: FastifyInstance, controller: KbController): void {
  protectedRoutes(
    app,
    (h) => controller.authorize(h),
    (scope) => {
      scope.withTypeProvider<ZodTypeProvider>().get(
        '/kb/search',
        {
          schema: {
            summary:
              'Knowledge-base chunks matching any word of the query or the ticket, best first',
            security: [{ bearer: [] }],
            // Exactly one of q, or ticket_id to search with that ticket's own text (REQ-544).
            querystring: z
              .object({
                q: z.string().min(1).max(4_000).optional(),
                ticket_id: TicketId.optional(),
                limit: z.coerce.number().int().min(1).max(20).default(5),
              })
              .refine((v) => (v.q === undefined) !== (v.ticket_id === undefined), {
                error: 'give exactly one of q and ticket_id',
              }),
            response: {
              200: z.object({
                results: z.array(Hit).readonly(),
                // The ids alone, in order, for a workflow to pass to /drafts/check (D-616).
                chunk_ids: z.array(z.string()).readonly(),
              }),
              ...errors,
            },
          },
        },
        async (req, reply) => {
          const { q, ticket_id: ticketId, limit } = req.query;
          const r = await controller.search(
            q !== undefined ? { q } : { ticket_id: ticketId ?? '' },
            limit,
          );
          return reply.code(r.status).send(r.body);
        },
      );
    },
  );
}
