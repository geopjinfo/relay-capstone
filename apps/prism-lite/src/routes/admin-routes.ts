import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AdminController, AdminInput, AdminReply } from '../controllers/admin-controller.js';
import type { PrismFastify } from './chat-routes.js';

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

/** Registered only with PRISM_ADMIN_TOKEN set (REQ-419, REQ-424, REQ-530); the api is the caller. */
export function adminRoutes(app: PrismFastify, admin: AdminController): void {
  // No response schemas yet: `AdminReply.body` is untyped and has no shared wire schema per route (D-2962).
  app.get('/admin/requests', async (req, reply) => send(reply, await admin.requests(inputOf(req))));
  app.get('/admin/usage', async (req, reply) => send(reply, await admin.usage(inputOf(req))));
  app.get('/admin/capture', async (req, reply) => send(reply, await admin.capture(inputOf(req))));
  app.put('/admin/capture', async (req, reply) =>
    send(reply, await admin.setCapture(inputOf(req))),
  );
  app.delete('/admin/capture', async (req, reply) =>
    send(reply, await admin.removeCapture(inputOf(req))),
  );
  app.get<{ Params: { id: string } }>('/admin/requests/:id/content', async (req, reply) =>
    send(reply, await admin.content(inputOf(req, req.params.id))),
  );
}
