import type { FastifyInstance } from 'fastify';
import type { ErrorReply } from '../controllers/reply.js';

/**
 * Registers routes in their own scope behind the bearer check, which runs on `onRequest`, before
 * any validation, so a caller without a token learns nothing from a 400.
 */
export function protectedRoutes(
  app: FastifyInstance,
  authorize: (authorization: string | undefined) => Promise<ErrorReply | undefined>,
  add: (scope: FastifyInstance) => void,
): void {
  void app.register((scope: FastifyInstance, _opts, done) => {
    scope.addHook('onRequest', async (req, reply) => {
      const refused = await authorize(req.headers.authorization);
      if (refused !== undefined) return reply.code(refused.status).send(refused.body);
      return undefined;
    });
    add(scope);
    done();
  });
}
