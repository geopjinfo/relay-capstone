import { createHash, timingSafeEqual } from 'node:crypto';
import { GatewayRunKeyMint } from '@relay/contract';
import { z } from 'zod';
import type { PrismFastify } from './chat-routes.js';
import { reply200, ResponseShapeError } from './zod-serializer.js';

interface RunKeyAdmin {
  mint(workspaceId: string): Promise<{ readonly keyId: string; readonly key: string }>;
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const Workspace = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
const error = (code: string, message: string) => ({ error: { code, message } });
const ClientStatus = z.object({
  statusCode: z.union([z.literal(400), z.literal(413), z.literal(415)]),
});
// Only the SQLSTATE: the database's message could name the key's hash.
const SqlState = z.object({ code: z.string().regex(/^[0-9A-Z]{5}$/) });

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
    routes.setErrorHandler((err, req, reply) => {
      const client = ClientStatus.safeParse(err);
      if (client.success) {
        return reply
          .code(client.data.statusCode)
          .send(error('invalid_request', 'invalid run key request'));
      }
      const state = SqlState.safeParse(err);
      const sqlstate = state.success ? state.data.code : undefined;
      if (sqlstate === '23505') {
        // set_run_key refuses to take over another key that already uses the id.
        return reply
          .code(409)
          .send(error('run_key_taken', 'another key already uses this workspace run key id'));
      }
      // A shape error names issue paths only: the body holds the key.
      req.log.error(
        err instanceof ResponseShapeError ? { error: err.name, issues: err.issues } : { sqlstate },
        'run key request failed',
      );
      return reply.code(500).send(error('internal', 'internal error'));
    });
    routes.post<{ Params: { workspaceId: string } }>(
      '/admin/workspaces/:workspaceId/run-key',
      reply200(GatewayRunKeyMint),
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
