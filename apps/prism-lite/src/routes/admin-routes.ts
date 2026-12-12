import {
  AiCapture,
  AiCaptureChange,
  AiCaptureRemoved,
  AiRequestContent,
  AiRequestList,
} from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AdminController, AdminInput, AdminReply } from '../controllers/admin-controller.js';
import type { PrismFastify } from './chat-routes.js';
import { reply200 } from './zod-serializer.js';

const header =
  (req: FastifyRequest) =>
  (name: string): string | undefined => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : undefined;
  };

const inputOf = (req: FastifyRequest, id?: string): AdminInput => ({
  query: req.query,
  header: header(req),
  body: req.body,
  ...(id === undefined ? {} : { id }),
});

const send = (reply: FastifyReply, out: AdminReply): FastifyReply =>
  reply.code(out.status).header('cache-control', 'no-store').send(out.body);

const Count = z.string().regex(/^\d+$/);
const UsageSums = z.strictObject({
  requests: z.int(),
  errors: z.int(),
  fallbacks: z.int(),
  cache_hits: z.int(),
  cache_lookups: z.int(),
  cache_hit_rate: z.number().nullable(),
  prompt_tokens: Count,
  completion_tokens: Count,
  cost_micros: Count,
  charged_micros: Count,
});

// No contract schema: only the ops console and verify-cli read it, never the api (D-2963).
const UsageReport = z.strictObject({
  from: z.string(),
  to: z.string(),
  group_by: z.enum(['key', 'model', 'provider']),
  // USAGE_GROUP_LIMIT in the request repository; routes don't import repositories.
  groups: z.array(UsageSums.extend({ group: z.string().nullable() })).max(500),
  totals: UsageSums,
  truncated: z.boolean(),
});

/** Registered only with PRISM_ADMIN_TOKEN set (REQ-419, REQ-424, REQ-530); the api is the caller. */
export function adminRoutes(app: PrismFastify, admin: AdminController): void {
  app.get('/admin/requests', reply200(AiRequestList), async (req, reply) =>
    send(reply, await admin.requests(inputOf(req))),
  );
  app.get('/admin/usage', reply200(UsageReport), async (req, reply) =>
    send(reply, await admin.usage(inputOf(req))),
  );
  app.get('/admin/capture', reply200(AiCapture), async (req, reply) =>
    send(reply, await admin.capture(inputOf(req))),
  );
  app.put('/admin/capture', reply200(AiCaptureChange), async (req, reply) =>
    send(reply, await admin.setCapture(inputOf(req))),
  );
  app.delete('/admin/capture', reply200(AiCaptureRemoved), async (req, reply) =>
    send(reply, await admin.removeCapture(inputOf(req))),
  );
  app.get<{ Params: { id: string } }>(
    '/admin/requests/:id/content',
    reply200(AiRequestContent),
    async (req, reply) => send(reply, await admin.content(inputOf(req, req.params.id))),
  );
}
