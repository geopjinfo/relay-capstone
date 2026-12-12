import { createHash, timingSafeEqual } from 'node:crypto';
import { GatewayKey, GatewayKeyList, MintedGatewayKey } from '@relay/contract';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import type { ExternalKeyController, KeyReply } from '../controllers/external-key-controller.js';
import type { PrismFastify } from './chat-routes.js';
import { replies, ResponseShapeError } from './zod-serializer.js';

const digest = (value: string) => createHash('sha256').update(value).digest();
const ClientStatus = z.object({
  statusCode: z.union([z.literal(400), z.literal(413), z.literal(415)]),
});
// Only a SQLSTATE: a database error's detail or message can quote the row, hash included.
const SqlState = z.object({ code: z.string().regex(/^[0-9A-Z]{5}$/) });
const error = (code: string, message: string) => ({ error: { code, message } });
const send = (reply: FastifyReply, out: KeyReply) => reply.code(out.status).send(out.body);

/**
 * Keys for apps outside Relay (REQ-423), served only with PRISM_EXTERNAL_KEYS on, to the holder
 * of the admin token. Part two puts the Relay api in front, to check who may ask and audit each
 * mint and revoke; until then nothing here writes an audit row.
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
      const state = SqlState.safeParse(err);
      // The class tells a pool timeout from a parse failure; a message could hold a row or host.
      req.log.error(
        err instanceof ResponseShapeError
          ? { error: err.name, issues: err.issues }
          : state.success
            ? { sqlstate: state.data.code }
            : { error: err instanceof Error ? err.name : typeof err },
        'gateway key request failed',
      );
      return reply.code(500).send(error('internal', 'internal error'));
    });
    routes.get<{ Params: { workspaceId: string } }>(
      base,
      replies({ 200: GatewayKeyList }),
      async (req, reply) => send(reply, await controller.list(req.params.workspaceId)),
    );
    routes.post<{ Params: { workspaceId: string } }>(
      base,
      { bodyLimit: 16_384, ...replies({ 201: MintedGatewayKey }) },
      async (req, reply) => send(reply, await controller.mint(req.params.workspaceId, req.body)),
    );
    routes.post<{ Params: { workspaceId: string; keyId: string } }>(
      `${base}/:keyId/revoke`,
      replies({ 200: GatewayKey }),
      async (req, reply) =>
        send(reply, await controller.revoke(req.params.workspaceId, req.params.keyId)),
    );
    done();
  });
}
