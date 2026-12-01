import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { KbController } from '../controllers/kb-controller.js';
import { errors } from './errors.js';
import { protectedRoutes } from './protected.js';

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
            summary: 'Knowledge-base chunks matching any word of the query, best first',
            security: [{ bearer: [] }],
            querystring: z.object({
              q: z.string().min(1).max(4_000),
              limit: z.coerce.number().int().min(1).max(20).default(5),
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
          const r = await controller.search(req.query.q, req.query.limit);
          return reply.code(r.status).send(r.body);
        },
      );
    },
  );
}
