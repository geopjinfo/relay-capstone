import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ExternalKeyController, KeyReply } from '../controllers/external-key-controller.js';
import type { PrismFastify } from './chat-routes.js';

const digest = (value: string) => createHash('sha256').update(value).digest();
const ClientStatus = z.object({
  statusCode: z.union([z.literal(400), z.literal(413), z.literal(415)]),
});
const error = (code: string, message: string) => ({ error: { code, message } });
const send = (reply: FastifyReply, out: KeyReply) => reply.code(out.status).send(out.body);

/**
 * Keys for apps outside Relay (REQ-423), served only with PRISM_EXTERNAL_KEYS on. The Relay api
 * is the only caller: it checks who may ask and audits each mint and revoke.
 */
export function externalKeyRoutes(
  app: PrismFastify,
  token: string,
  controller: ExternalKeyController,
): void {
  const expected = digest(`Bearer ${token}`);
  const base = '/admin/workspaces/:workspaceId/gateway-keys';
  void app.register((routes, _opts, done) => {
    routes.addHook('onRequest', async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      const auth = req.headers.authorization;
      if (auth === undefined || !timingSafeEqual(expected, digest(auth))) {
        return reply.code(401).send(error('unauthorized', 'missing or invalid admin token'));
      }
    });
    routes.setErrorHandler((err, req, reply) => {
      const parsed = ClientStatus.safeParse(err);
      if (parsed.success) {
        return reply
          .code(parsed.data.statusCode)
          .send(error('invalid_request', 'invalid gateway key request'));
      }
      // No error detail: a failed insert's context can quote the row, hash included.
      req.log.error('gateway key request failed');
      return reply.code(500).send(error('internal', 'internal error'));
    });
    routes.get<{ Params: { workspaceId: string } }>(base, async (req, reply) =>
      send(reply, await controller.list(req.params.workspaceId)),
    );
    routes.post<{ Params: { workspaceId: string } }>(
      base,
      { bodyLimit: 16_384 },
      async (req, reply) => send(reply, await controller.mint(req.params.workspaceId, req.body)),
    );
    routes.post<{ Params: { workspaceId: string; keyId: string } }>(
      `${base}/:keyId/revoke`,
      async (req, reply) =>
        send(reply, await controller.revoke(req.params.workspaceId, req.params.keyId)),
    );
    done();
  });
}
