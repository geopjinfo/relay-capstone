import swagger from '@fastify/swagger';
import { fastify, type FastifyError, type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { DeskController } from './controllers/desk-controller.js';
import type { GuardController } from './controllers/guard-controller.js';
import type { KbController } from './controllers/kb-controller.js';
import type { PolicyController } from './controllers/policy-controller.js';
import type { TicketController } from './controllers/ticket-controller.js';
import type { ToolController } from './controllers/tool-controller.js';
import type { ShellErrorCode } from './domain/errors.js';
import { deskRoutes } from './routes/desk-routes.js';
import { guardRoutes } from './routes/guard-routes.js';
import { kbRoutes } from './routes/kb-routes.js';
import { policyRoutes } from './routes/policy-routes.js';
import { ticketRoutes } from './routes/ticket-routes.js';
import { toolRoutes } from './routes/tool-routes.js';

export const BODY_LIMIT_BYTES = 1_048_576;

export interface AppDeps {
  readonly logger: Logger;
  readonly version: string;
  /** Absent in tests that only need the shell. */
  readonly tickets?: TicketController;
  readonly kb?: KbController;
  readonly policy?: PolicyController;
  readonly desk?: DeskController;
  readonly tools?: ToolController;
  readonly guard?: GuardController;
}

export type TrustdeskFastify = ReturnType<typeof buildApp>;

const fail = (code: ShellErrorCode | 'invalid_request', message: string) => ({
  error: { code, message },
});

// Fastify's parser and body errors can quote the request, so those get one message per status.
const SHELL_MESSAGES: Readonly<Partial<Record<number, string>>> = {
  400: 'the request is malformed or invalid',
  413: 'the request body is too large',
  415: 'the content type is not supported',
};

const Health = z.object({ status: z.literal('ok') });

/** The HTTP shell: one error shape, an OpenAPI document generated from the route schemas. */
export function buildApp(deps: AppDeps) {
  const app = fastify({
    loggerInstance: deps.logger,
    bodyLimit: BODY_LIMIT_BYTES,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler((err: FastifyError, req, reply) => {
    // Fastify's own 4xx (bad JSON, too large, failed validation) keep their status.
    const status = err.statusCode !== undefined && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err }, 'request failed');
    const code =
      status === 413 ? 'request_too_large' : status === 500 ? 'internal' : 'invalid_request';
    return reply.code(status).send(fail(code, clientMessage(err, status)));
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send(fail('not_found', 'no such route')));
  void app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'TrustDesk API',
        version: deps.version,
        description:
          'Support desk for the Relay TrustDesk showcase. Every route but /health and ' +
          '/openapi.json takes `Authorization: Bearer <token>`, checked with Relay, except the ' +
          'refund review tool, which takes only the gated order_action credential. ' +
          'Every error is ' +
          '`{"error": {"code", "message"}}`.',
      },
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer' },
          // REQ-545: the gated node's credential, not a Relay token.
          toolToken: { type: 'http', scheme: 'bearer' },
        },
      },
    },
    transform: jsonSchemaTransform,
  });
  void app.register((scoped: FastifyInstance, _opts, done) => {
    const typed = scoped.withTypeProvider<ZodTypeProvider>();
    typed.get('/health', { schema: { summary: 'Liveness', response: { 200: Health } } }, () => ({
      status: 'ok' as const,
    }));
    typed.get('/openapi.json', { schema: { hide: true } }, () => scoped.swagger());
    if (deps.tickets !== undefined) ticketRoutes(scoped, deps.tickets);
    if (deps.kb !== undefined) kbRoutes(scoped, deps.kb);
    if (deps.policy !== undefined) policyRoutes(scoped, deps.policy);
    if (deps.desk !== undefined) deskRoutes(scoped, deps.desk);
    if (deps.tools !== undefined) toolRoutes(scoped, deps.tools);
    if (deps.guard !== undefined) guardRoutes(scoped, deps.guard);
    done();
  });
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
