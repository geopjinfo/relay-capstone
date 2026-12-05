import type { AdminController, AdminInput } from '../controllers/admin-controller.js';
import type { PrismFastify } from './chat-routes.js';

/** Registered only with PRISM_ADMIN_TOKEN set (REQ-419); the Relay api is the one caller. */
export function adminRoutes(app: PrismFastify, admin: AdminController): void {
  const routes = [
    ['/admin/requests', (input: AdminInput) => admin.requests(input)],
    ['/admin/usage', (input: AdminInput) => admin.usage(input)],
  ] as const;
  for (const [path, handle] of routes) {
    app.get(path, async (req, reply) => {
      const out = await handle({
        query: req.query,
        header: (name) => {
          const v = req.headers[name];
          return typeof v === 'string' ? v : undefined;
        },
      });
      return reply.code(out.status).header('cache-control', 'no-store').send(out.body);
    });
  }
}
