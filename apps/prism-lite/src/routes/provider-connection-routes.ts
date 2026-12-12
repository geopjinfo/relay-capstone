import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionHealthList,
  ProviderConnectionInput,
  ProviderConnectionParams,
  ProviderConnectionTest,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderModelList,
  ProviderKeyParams,
} from '../provider-connection-dependencies.js';
import { type ConnectionHealth, HEALTH_WINDOW_MS } from '../domain/connection-health.js';
import type { PrismFastify } from './chat-routes.js';
import { reply200, ResponseShapeError } from './zod-serializer.js';

interface ConnectionAdmin {
  list(workspaceId: string): Promise<readonly ProviderConnection[]>;
  register(
    workspaceId: string,
    input: ProviderConnectionInput,
  ): Promise<ProviderConnection | null | undefined>;
  setEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
  ): Promise<ProviderConnection | undefined>;
  test(workspaceId: string, id: string): Promise<{ readonly ok: boolean } | undefined>;
  keys(workspaceId: string, id: string): Promise<ProviderKeyList | undefined>;
  models(workspaceId: string, id: string): Promise<ProviderModelList | undefined>;
  rotate(
    workspaceId: string,
    id: string,
    input: ProviderKeyInput,
  ): Promise<ProviderKeyList | 'not_found' | 'rotation_in_progress' | 'key_limit'>;
  revoke(workspaceId: string, id: string, keyId: string): Promise<ProviderKeyList | undefined>;
}

const digest = (value: string) => createHash('sha256').update(value).digest();
const Workspace = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/);
// pg's DatabaseError shape: a bare five-letter code could be a Node errno such as EPIPE.
const SqlState = z.object({
  code: z.string().regex(/^[0-9A-Z]{5}$/),
  severity: z.string(),
  routine: z.string(),
});
const ClientStatus = z.object({
  statusCode: z.union([z.literal(400), z.literal(413), z.literal(415)]),
});
const ConnectionList = z.array(ProviderConnection);
const error = (code: string, message: string) => ({ error: { code, message } });

export function providerConnectionRoutes(
  app: PrismFastify,
  token: string,
  service: ConnectionAdmin,
  health?: Pick<ConnectionHealth, 'snapshot'>,
): void {
  const expected = digest(`Bearer ${token}`);
  const base = '/admin/workspaces/:workspaceId/connections';
  const record = `${base}/:connectionId`;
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
          .send(error('invalid_request', 'invalid connection request'));
      }
      const state = SqlState.safeParse(err);
      // The class or SQLSTATE says why; a message could quote a row, a host or the key.
      req.log.error(
        err instanceof ResponseShapeError
          ? { error: err.name, issues: err.issues }
          : state.success
            ? { sqlstate: state.data.code }
            : { error: err instanceof Error ? err.name : typeof err },
        'provider connection request failed',
      );
      return reply.code(500).send(error('internal', 'internal error'));
    });

    routes.get<{ Params: { workspaceId: string } }>(
      base,
      reply200(ConnectionList),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        if (!scope.success)
          return reply.code(400).send(error('invalid_request', 'invalid workspace'));
        return reply.send(await service.list(scope.data));
      },
    );

    // Static, so it never reads as a connection id.
    routes.get<{ Params: { workspaceId: string } }>(
      `${base}/health`,
      reply200(ProviderConnectionHealthList),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        if (!scope.success)
          return reply.code(400).send(error('invalid_request', 'invalid workspace'));
        // Without the gateway's counters (connections off in this process) nothing has been seen.
        return reply.send(
          health?.snapshot(scope.data) ?? {
            breaker: false,
            windowMs: HEALTH_WINDOW_MS,
            connections: [],
          },
        );
      },
    );

    routes.post<{ Params: { workspaceId: string } }>(
      base,
      { bodyLimit: 16_384, ...reply200(ProviderConnection) },
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const body = ProviderConnectionInput.safeParse(req.body);
        if (!body.success || !scope.success)
          return reply.code(400).send(error('invalid_request', 'invalid connection request'));
        const out = await service.register(scope.data, body.data);
        if (out === null)
          return reply
            .code(400)
            .send(error('connection_limit', 'workspace provider connection limit reached'));
        if (out === undefined)
          return reply
            .code(400)
            .send(error('invalid_request', 'provider URL or model is not allowlisted'));
        return reply.send(out);
      },
    );

    routes.post<{ Params: { workspaceId: string; connectionId: string } }>(
      `${record}/test`,
      reply200(ProviderConnectionTest),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = ProviderConnectionParams.safeParse({
          connectionId: req.params.connectionId,
        });
        if (!scope.success || !params.success)
          return reply.code(400).send(error('invalid_request', 'invalid connection'));
        const out = await service.test(scope.data, params.data.connectionId);
        if (out === undefined)
          return reply.code(404).send(error('not_found', 'connection not found'));
        return reply.send(out);
      },
    );

    routes.put<{ Params: { workspaceId: string; connectionId: string } }>(
      `${record}/enabled`,
      { bodyLimit: 1_024, ...reply200(ProviderConnection) },
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = ProviderConnectionParams.safeParse({
          connectionId: req.params.connectionId,
        });
        const body = ProviderConnectionEnabled.safeParse(req.body);
        if (!scope.success || !params.success || !body.success)
          return reply.code(400).send(error('invalid_request', 'invalid connection request'));
        const out = await service.setEnabled(
          scope.data,
          params.data.connectionId,
          body.data.enabled,
        );
        if (out === undefined)
          return reply.code(404).send(error('not_found', 'connection not found'));
        return reply.send(out);
      },
    );
    routes.get<{ Params: { workspaceId: string; connectionId: string } }>(
      `${record}/models`,
      reply200(ProviderModelList),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = ProviderConnectionParams.safeParse({
          connectionId: req.params.connectionId,
        });
        if (!scope.success || !params.success)
          return reply.code(400).send(error('invalid_request', 'invalid connection'));
        const out = await service.models(scope.data, params.data.connectionId);
        if (out === undefined)
          return reply.code(404).send(error('not_found', 'connection not found'));
        return reply.send(out);
      },
    );
    routes.get<{ Params: { workspaceId: string; connectionId: string } }>(
      `${record}/keys`,
      reply200(ProviderKeyList),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = ProviderConnectionParams.safeParse({
          connectionId: req.params.connectionId,
        });
        if (!scope.success || !params.success)
          return reply.code(400).send(error('invalid_request', 'invalid connection'));
        const out = await service.keys(scope.data, params.data.connectionId);
        if (out === undefined)
          return reply.code(404).send(error('not_found', 'connection not found'));
        return reply.send(out);
      },
    );

    routes.post<{ Params: { workspaceId: string; connectionId: string } }>(
      `${record}/keys`,
      { bodyLimit: 16_384, ...reply200(ProviderKeyList) },
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = ProviderConnectionParams.safeParse({
          connectionId: req.params.connectionId,
        });
        const body = ProviderKeyInput.safeParse(req.body);
        if (!scope.success || !params.success || !body.success)
          return reply.code(400).send(error('invalid_request', 'invalid key request'));
        const out = await service.rotate(scope.data, params.data.connectionId, body.data);
        if (out === 'not_found')
          return reply.code(404).send(error('not_found', 'connection not found'));
        if (out === 'rotation_in_progress')
          return reply
            .code(409)
            .send(error(out, 'the connection already has two active keys; revoke one first'));
        if (out === 'key_limit')
          return reply.code(409).send(error(out, 'the connection has reached its key limit'));
        return reply.send(out);
      },
    );

    routes.post<{ Params: { workspaceId: string; connectionId: string; keyId: string } }>(
      `${record}/keys/:keyId/revoke`,
      reply200(ProviderKeyList),
      async (req, reply) => {
        const scope = Workspace.safeParse(req.params.workspaceId);
        const params = ProviderKeyParams.safeParse({
          connectionId: req.params.connectionId,
          keyId: req.params.keyId,
        });
        if (!scope.success || !params.success)
          return reply.code(400).send(error('invalid_request', 'invalid key'));
        const out = await service.revoke(scope.data, params.data.connectionId, params.data.keyId);
        if (out === undefined) return reply.code(404).send(error('not_found', 'key not found'));
        return reply.send(out);
      },
    );
    done();
  });
}
