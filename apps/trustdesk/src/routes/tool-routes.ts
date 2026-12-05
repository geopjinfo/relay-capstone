import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ToolController } from '../controllers/tool-controller.js';
import { ErrorBody } from './errors.js';
import { protectedRoutes } from './protected.js';

const OrderId = z.string().regex(/^ord_[1-9]\d*$/);
const Review = z.object({
  status: z.literal('review_opened'),
  reference_id: z.string(),
  order_id: OrderId,
  amount: z.number(),
  currency: z.string(),
});
const KeyHeader = z.object({ 'idempotency-key': z.string().min(1).max(200) });

/**
 * The brief's `start_refund_review` on the mock world's order contract, so the pack's gated
 * order_action node (action `refund`) calls it (REQ-545, D-1020). The reviewer sets the amount,
 * so the body takes none, and a replacement isn't offered.
 */
export function toolRoutes(app: FastifyInstance, controller: ToolController): void {
  protectedRoutes(
    app,
    (h) => Promise.resolve(controller.authorize(h)),
    (scope) => {
      scope.withTypeProvider<ZodTypeProvider>().post(
        '/orders/:orderId/refund',
        {
          schema: {
            summary:
              'start_refund_review: open a refund review for the order total; once per Idempotency-Key',
            description:
              "Takes only the gated order_action node's credential as the bearer token. A repeat " +
              'with the same key answers the stored review with `x-mockworld-replayed: true`.',
            security: [{ toolToken: [] }],
            params: z.object({ orderId: OrderId }),
            headers: KeyHeader,
            body: z.strictObject({}).optional(),
            response: {
              200: Review,
              400: ErrorBody,
              403: ErrorBody,
              404: ErrorBody,
              409: ErrorBody,
            },
          },
        },
        async (req, reply) => {
          const r = await controller.startRefundReview(
            req.headers['idempotency-key'],
            req.params.orderId,
          );
          // The tool never asks Relay, so a 401 or 503 here is a bug and goes to the 500 handler.
          if (r.status === 401 || r.status === 503) throw new Error(r.body.error.message);
          if (r.status !== 200) return reply.code(r.status).send(r.body);
          if (r.body.replayed) void reply.header('x-mockworld-replayed', 'true');
          return reply.code(200).send(r.body.review);
        },
      );
    },
  );
}
