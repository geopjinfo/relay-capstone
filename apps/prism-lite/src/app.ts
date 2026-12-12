import { fastify, type FastifyError } from 'fastify';
import type { Logger } from 'pino';
import type { ConsoleAssets } from './console-assets.js';
import type { AdminController } from './controllers/admin-controller.js';
import type { ChatController } from './controllers/chat-controller.js';
import { errorType, type AppErrorCode } from './domain/errors.js';
import { adminRoutes } from './routes/admin-routes.js';
import { externalKeyRoutes } from './routes/external-key-routes.js';
import { providerConnectionRoutes } from './routes/provider-connection-routes.js';
import { workspaceRouteRoutes } from './routes/workspace-route-routes.js';
import { runKeyRoutes } from './routes/run-key-routes.js';
import type { RunKeys } from './services/run-keys.js';
import type { ExternalKeyController } from './controllers/external-key-controller.js';
import type { ConnectionHealth } from './domain/connection-health.js';
import type { GatewayTracer } from './domain/tracing.js';
import type { ProviderConnections } from './services/provider-connections.js';
import type { RouteTester } from './services/route-test.js';
import type { WorkspaceRoutes } from './services/workspace-routes.js';
import { chatRoutes, type PrismFastify } from './routes/chat-routes.js';
import { consoleRoutes } from './routes/console-routes.js';
import { zodSerializerCompiler } from './routes/zod-serializer.js';

/** Fastify's default, stated so the 413 rule is visible here. */
export const BODY_LIMIT_BYTES = 1_048_576;

export interface AppDeps {
  readonly logger: Logger;
  readonly chat: ChatController;
  /** The request span around each chat call (REQ-425); absent, nothing is traced. */
  readonly tracer?: GatewayTracer;
  /** Absent without PRISM_ADMIN_TOKEN, so no admin route exists (REQ-419). */
  readonly admin?: AdminController;
  readonly connections?: {
    readonly adminToken: string;
    readonly service: ProviderConnections;
    /** What the gateway has seen of each connection (REQ-421). */
    readonly health?: Pick<ConnectionHealth, 'snapshot'>;
  };
  /** Workspace routes over those connections (REQ-415); present only beside them. */
  readonly routes?: {
    readonly adminToken: string;
    readonly service: WorkspaceRoutes;
    /** Sends a test prompt through a route as the workspace's run key (REQ-426). */
    readonly tester?: RouteTester;
  };
  /** Each workspace's run key for Relay's worker (REQ-416); present only beside connections. */
  readonly runKeys?: { readonly adminToken: string; readonly service: RunKeys };
  /** Absent unless PRISM_EXTERNAL_KEYS is on (REQ-423). */
  readonly externalKeys?: {
    readonly adminToken: string;
    readonly controller: ExternalKeyController;
  };
  /** The ops console page (REQ-531); served only beside the admin routes. */
  readonly console?: ConsoleAssets;
}

const fail = (code: AppErrorCode, message: string) => ({
  error: { code, type: errorType(code), message },
});

// Fastify's parser and body errors can quote the request, so those get one message per status.
const SHELL_MESSAGES: Readonly<Partial<Record<number, string>>> = {
  400: 'the request is malformed or invalid',
  413: 'the request body is too large',
  415: 'the content type is not supported',
};

/** The HTTP shell: one route, one error shape (REQ-122), no state of its own. */
export function buildApp(deps: AppDeps): PrismFastify {
  const app = fastify({ loggerInstance: deps.logger, bodyLimit: BODY_LIMIT_BYTES });
  // Routes declare only 2xx response schemas, so error envelopes keep the default serializer.
  app.setSerializerCompiler(zodSerializerCompiler);
  app.setErrorHandler((err: FastifyError, req, reply) => {
    // Fastify's own 4xx (bad JSON, too large, wrong content type) keep their status.
    const status = err.statusCode !== undefined && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err }, 'request failed');
    const code =
      status === 413 ? 'request_too_large' : status === 500 ? 'internal' : 'invalid_request';
    return reply.code(status).send(fail(code, clientMessage(err, status)));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(fail('not_found', 'no such route')));
  chatRoutes(app, deps.chat, deps.tracer);
  if (deps.admin !== undefined) {
    adminRoutes(app, deps.admin);
    if (deps.console !== undefined) consoleRoutes(app, deps.console);
  }
  if (deps.connections !== undefined)
    providerConnectionRoutes(
      app,
      deps.connections.adminToken,
      deps.connections.service,
      deps.connections.health,
    );
  if (deps.routes !== undefined)
    workspaceRouteRoutes(app, deps.routes.adminToken, deps.routes.service, deps.routes.tester);
  if (deps.runKeys !== undefined) runKeyRoutes(app, deps.runKeys.adminToken, deps.runKeys.service);
  if (deps.externalKeys !== undefined)
    externalKeyRoutes(app, deps.externalKeys.adminToken, deps.externalKeys.controller);
  return app;
}

/**
 * Validation errors name schema paths, not values, and app errors carry their own message, so
 * only Fastify's other errors (`FST_*`: bad JSON, body too large, wrong content type) are replaced.
 */
function clientMessage(err: FastifyError, status: number): string {
  if (status === 500) return 'internal error';
  // App errors can reach here without a code, whatever FastifyError's type says.
  const code: unknown = err.code;
  const fastifyOwn = typeof code === 'string' && code.startsWith('FST_');
  if (err.validation !== undefined || !fastifyOwn) return err.message;
  return SHELL_MESSAGES[status] ?? 'the request was refused';
}
