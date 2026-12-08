import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { PrismFastify } from './chat-routes.js';

interface RunKeyAdmin {
  mint(workspaceId: string): Promise<{ readonly keyId: string; readonly key: string }>;
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const Workspace = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
const error = (code: string, message: string) => ({ error: { code, message } });

/** Mints a workspace's run key (REQ-416), under the same admin token as connections. */
export function runKeyRoutes(app: PrismFastify, token: string, service: RunKeyAdmin): void {
  const expected = digest(`Bearer ${token}`);
  void app.register((routes, _opts, done) => {
    routes.addHook('onRequest', async (req, reply) => {
      // The answer holds a key: nothing between here and the caller may keep it.
      void reply.header('cache-control', 'no-store');
      const auth = req.headers.authorization;
      if (auth === undefined || !timingSafeEqual(expected, digest(auth))) {
        return reply.code(401).send(error('unauthorized', 'missing or invalid admin token'));
      }
    });
    routes.setErrorHandler((_err, req, reply) => {
      // Never the error itself: a database message could name the key's hash.
      req.log.error('run key request failed');
      return reply.code(500).send(error('internal', 'internal error'));
    });
    routes.post<{ Params: { workspaceId: string } }>(
      '/admin/workspaces/:workspaceId/run-key',
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        if (!scope.success)
          return reply.code(400).send(error('invalid_request', 'invalid workspace'));
        return reply.send(await service.mint(scope.data));
      },
    );
    done();
  });
}
