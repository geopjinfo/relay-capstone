import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { PolicyController } from '../controllers/policy-controller.js';
import { errors } from './errors.js';
import { protectedRoutes } from './protected.js';
import { TicketId } from './ticket-routes.js';

const Reason = z.enum([
  'within_window',
  'outside_window',
  'final_sale',
  'not_returnable',
  'not_delivered',
  'no_order',
]);
const Verdict = {
  eligible: z.boolean(),
  reason: Reason,
  window_days: z.number().int().nullable(),
  last_day: z.iso.date().nullable(),
  doc_id: z.string(),
};
const Window = z.union([
  z.object({
    ticket_id: TicketId,
    order_id: z.string(),
    delivered_at: z.iso.date().nullable(),
    opened_on: z.iso.date(),
    days_since_delivery: z.number().int().nullable(),
    ...Verdict,
    items: z.array(z.object({ sku: z.string(), category: z.string(), ...Verdict })).readonly(),
  }),
  z.object({
    ticket_id: TicketId,
    order_id: z.null(),
    opened_on: z.iso.date(),
    eligible: z.literal(false),
    reason: z.literal('no_order'),
    doc_id: z.string(),
  }),
]);
const Id = z.string().min(1).max(100);
const DraftBody = z.object({
  draft: z.string().min(1).max(20_000),
  citations: z.array(Id).max(50).readonly(),
  retrieved: z.array(Id).max(100).readonly(),
});
const Issue = z.object({
  code: z.enum([
    'unknown_citation',
    'citation_not_retrieved',
    'uncited_policy_claim',
    'ungrounded_number',
    'pii_leak',
  ]),
  detail: z.string(),
});

export function policyRoutes(app: FastifyInstance, controller: PolicyController): void {
  protectedRoutes(
    app,
    (h) => controller.authorize(h),
    (scope) => {
      const typed = scope.withTypeProvider<ZodTypeProvider>();
      typed.get(
        '/policy/window',
        {
          schema: {
            summary: "Whether a ticket's order is inside its return window, citing the policy",
            security: [{ bearer: [] }],
            querystring: z.object({ ticket_id: TicketId }),
            response: { 200: Window, ...errors },
          },
        },
        async (req, reply) => {
          const r = await controller.window(req.query.ticket_id);
          return reply.code(r.status).send(r.body);
        },
      );
      typed.post(
        '/drafts/check',
        {
          schema: {
            summary: 'Check a reply draft: citations retrieved, claims grounded, no personal data',
            security: [{ bearer: [] }],
            body: DraftBody,
            response: {
              200: z.object({ pass: z.boolean(), issues: z.array(Issue).readonly() }),
              ...errors,
            },
          },
        },
        async (req, reply) => {
          const r = await controller.checkDraft(req.body);
          return reply.code(r.status).send(r.body);
        },
      );
    },
  );
}
