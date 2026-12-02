import {
  CatalogResponse,
  DEFAULT_PAGE_SIZE,
  DiscoveryPage,
  ErrorBody,
  WorkflowListQuery,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { CatalogController } from '../controllers/catalog-controller.js';
import type { WorkflowController } from '../controllers/workflow-controller.js';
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

/**
 * `GET /catalog/workflows` (REQ-621): published workflows a caller can start, with their usage
 * blocks. Production profile only, like `GET /catalog`.
 */
export function workflowDiscoveryRoutes(controller: WorkflowController): RouteRegistrar {
  return (app) => {
    app.get(
      '/catalog/workflows',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Published workflows as their serving versions define them, newest first, keyset paged: ' +
            'when to use each (`usage.when_to_use`), the input it takes (`usage.input_schema`), where ' +
            'to start it, and whether a run can wait for approval, changes things outside Relay or calls a model.',
          querystring: WorkflowListQuery,
          response: {
            200: DiscoveryPage,
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const { limit, cursor } = req.query;
        return sendResult(
          reply,
          await controller.discover({
            limit: limit ?? DEFAULT_PAGE_SIZE,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
      },
    );
  };
}
