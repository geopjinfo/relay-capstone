import {
  CatalogConnections,
  CheckConnectionRequest,
  Connection,
  ConnectionCheck,
  ConnectionList,
  ConnectionUsage,
  ConnectionParams,
  ErrorBody,
  NoBody,
  PutConnectionRequest,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ConnectionController } from '../controllers/connection-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/**
 * Connections (REQ-460). Registered only with `RELAY_CONNECTIONS` on, so the graded route set is
 * the v1 one. Credentials go in and never come out: answers carry settings, origins and versions.
 */
export function connectionRoutes(controller: ConnectionController): RouteRegistrar {
  return (app) => {
    app.put(
      '/connections/:name',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          body: PutConnectionRequest,
          response: { 201: Connection, ...writes, 422: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(req.params.name, req.body, req.log, auditSourceFor(req)),
        ),
    );
    app.get(
      '/catalog/connections',
      {
        schema: {
          tags: ['connections'],
          description:
            'Each connection by name with the idempotency support an admin declared for it, so the builder can say whether a step that uses it is sent once (REQ-480). Nothing else about a connection is shown here.',
          response: { 200: CatalogConnections, ...always },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.catalog()),
    );
    app.get(
      '/connections',
      { schema: { tags: ['connections'], response: { 200: ConnectionList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/connections/:name',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          response: { 200: Connection, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.name)),
    );
    app.get(
      '/connections/:name/usage',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          response: { 200: ConnectionUsage, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.usage(req.params.name)),
    );
    // A live call to a vendor with the stored credential: through the SSRF guard, GET only.
    app.post(
      '/connections/:name/check',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          body: CheckConnectionRequest,
          response: { 200: ConnectionCheck, ...writes, 422: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.check(req.params.name, req.body.url, req.log, auditSourceFor(req)),
        ),
    );
    for (const [verb, enabled] of [
      ['disable', false],
      ['enable', true],
    ] as const) {
      app.post(
        `/connections/:name/${verb}`,
        {
          schema: {
            tags: ['connections'],
            params: ConnectionParams,
            body: NoBody,
            response: { 200: Connection, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setEnabled(req.params.name, enabled, req.log, auditSourceFor(req)),
          ),
      );
    }
  };
}
