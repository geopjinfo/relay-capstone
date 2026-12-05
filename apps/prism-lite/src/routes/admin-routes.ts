import type { AdminController } from '../controllers/admin-controller.js';
import type { PrismFastify } from './chat-routes.js';

/** Registered only with PRISM_ADMIN_TOKEN set (REQ-419); the Relay api is the one caller. */
export function adminRoutes(app: PrismFastify, admin: AdminController): void {
  app.get('/admin/requests', async (req, reply) => {
    const out = await admin.requests({
      query: req.query,
      header: (name) => {
        const v = req.headers[name];
        return typeof v === 'string' ? v : undefined;
      },
    });
    return reply.code(out.status).header('cache-control', 'no-store').send(out.body);
  });
}
