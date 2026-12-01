import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { TicketController } from '../controllers/ticket-controller.js';
import { Customer, Order, Ticket } from '../domain/dataset.js';

const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const errors = { 400: ErrorBody, 401: ErrorBody, 404: ErrorBody, 503: ErrorBody };
const TicketId = z.string().regex(/^tkt_[1-9]\d*$/);
const Summary = Ticket.omit({ body: true });
const Params = z.object({ ticketId: TicketId });
// Masked: `d***@example.com` is no longer a valid address (REQ-547).
const MaskedCustomer = Customer.extend({ email: z.string(), phone: z.string().optional() });
const auth = { security: [{ bearer: [] }] };

/** Registers the ticket routes in their own scope, with auth before any validation. */
export function ticketRoutes(app: FastifyInstance, controller: TicketController): void {
  void app.register((scope: FastifyInstance, _opts, done) => {
    scope.addHook('onRequest', async (req, reply) => {
      const refused = await controller.authorize(req.headers.authorization);
      if (refused !== undefined) return reply.code(refused.status).send(refused.body);
      return undefined;
    });
    routes(scope, controller);
    done();
  });
}

function routes(app: FastifyInstance, controller: TicketController): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  typed.get(
    '/tickets',
    {
      schema: {
        summary: 'List tickets, by id, without the eval labels',
        ...auth,
        querystring: z.object({
          status: z.string().min(1).max(50).optional(),
          after: TicketId.optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: {
          200: z.object({ tickets: z.array(Summary).readonly(), next_after: TicketId.nullable() }),
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const { status, after, limit } = req.query;
      const r = await controller.list({
        limit,
        ...(status === undefined ? {} : { status }),
        ...(after === undefined ? {} : { after }),
      });
      return reply.code(r.status).send(r.body);
    },
  );
  typed.get(
    '/tickets/:ticketId',
    {
      schema: {
        summary: "A ticket with the customer's text as received",
        ...auth,
        params: Params,
        response: { 200: Ticket, ...errors },
      },
    },
    async (req, reply) => {
      const r = await controller.get(req.params.ticketId);
      return reply.code(r.status).send(r.body);
    },
  );
  typed.get(
    '/tickets/:ticketId/context',
    {
      schema: {
        summary:
          "A ticket with its customer, linked order and the customer's recent history, PII masked",
        ...auth,
        params: Params,
        response: {
          200: z.object({
            ticket: Ticket,
            customer: MaskedCustomer,
            order: Order.nullable(),
            recent_orders: z.array(Order).readonly(),
            history: z.array(Summary).readonly(),
          }),
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const r = await controller.context(req.params.ticketId);
      return reply.code(r.status).send(r.body);
    },
  );
}
