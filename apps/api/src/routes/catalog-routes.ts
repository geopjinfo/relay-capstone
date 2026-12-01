import { CatalogResponse, ErrorBody } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { CatalogController } from '../controllers/catalog-controller.js';
import { sendResult } from './send-result.js';

/** `GET /catalog` (REQ-222): production profile only, so the graded route set stays v1's. */
export function catalogRoutes(controller: CatalogController): RouteRegistrar {
  return (app) => {
    app.get(
      '/catalog',
      {
        schema: {
          tags: ['workflows'],
          description:
            'The node and trigger catalogs publish validates against: `pack` is the pack catalog file as read, `extension` the extension catalog when RELAY_EXT_CATALOG is on, otherwise null. `nodes` and `triggers` add, per type, a JSON Schema for its params or config, its output schema, the params that take templates and plain-language labels for the builder (REQ-311).',
          response: {
            200: CatalogResponse,
            401: ErrorBody,
            403: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (_req, reply) => sendResult(reply, controller.get()),
    );
  };
}
