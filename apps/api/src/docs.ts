import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { createJsonSchemaTransform } from 'fastify-type-provider-zod';
import type { RelayFastify } from './app.js';

/** Routes outside the Bearer check, and how each one authenticates (REQ-025). */
const PUBLIC_PREFIXES = ['/health', '/ready', '/docs'] as const;
const WEBHOOK_PREFIX = '/hooks/';

const zodTransform = createJsonSchemaTransform({
  zodToJsonConfig: {
    // The contract's JsonObject is a z.custom (it must reject an own __proto__ key, which
    // z.record silently drops), so JSON Schema can't express it on its own: show it as an object.
    unrepresentable: 'any',
    override: (ctx) => {
      if (ctx.zodSchema._zod.def.type === 'custom') {
        ctx.jsonSchema.type = 'object';
        ctx.jsonSchema.additionalProperties = true;
      }
    },
  },
});

type TransformInput = Parameters<typeof zodTransform>[0];

function securityFor(url: string): Record<string, string[]>[] {
  if (url.startsWith(WEBHOOK_PREFIX)) return [{ relaySecret: [] }];
  if (PUBLIC_PREFIXES.some((p) => url === p || url.startsWith(`${p}/`))) return [];
  return [{ bearer: [] }];
}

/**
 * OpenAPI generated from the route schemas, served with Swagger UI at /docs without auth
 * (REQ-047). Registered before any route, so its onRoute hook sees every one.
 */
export function registerDocs(app: RelayFastify, version: string): void {
  void app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Relay API',
        version,
        description:
          'Durable workflow engine. Platform routes take `Authorization: Bearer <RELAY_DEMO_TOKEN>`; ' +
          'webhooks take the workflow secret in `X-Relay-Secret`. Every error is ' +
          '`{"error": {"code", "message", "details?"}}`.',
      },
      components: {
        securitySchemes: {
          bearer: { type: 'http', scheme: 'bearer' },
          relaySecret: { type: 'apiKey', in: 'header', name: 'X-Relay-Secret' },
        },
      },
    },
    transform: (input: TransformInput) => {
      const out = zodTransform(input);
      return { ...out, schema: { ...out.schema, security: securityFor(input.url) } };
    },
  });
  void app.register(swaggerUi, { routePrefix: '/docs' });
}
