import {
  ErrorBody,
  Integration,
  IntegrationDiff,
  IntegrationDiffQuery,
  IntegrationList,
  IntegrationOperation,
  IntegrationOperationParams,
  IntegrationOperationQuery,
  IntegrationParams,
  PutIntegrationRequest,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { IntegrationController } from '../controllers/integration-controller.js';
import { auditSourceFor } from './audit-source.js';
import { INTEGRATION_SPEC_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };

/**
 * Integrations imported from OpenAPI specs (REQ-493 part two). Registered only with
 * `RELAY_OPENAPI_IMPORT` on, so the graded route set is the v1 one.
 */
export function integrationRoutes(controller: IntegrationController): RouteRegistrar {
  return (app) => {
    app.put(
      '/integrations/:name',
      {
        bodyLimit: INTEGRATION_SPEC_BODY_BYTES,
        schema: {
          tags: ['integrations'],
          description:
            'Imports an OpenAPI 3.0 or 3.1 spec, JSON or YAML, as the next version of the integration: sent inline as `spec`, or fetched once from an https `url` through the SSRF guard (no redirects, 5 MB, 15 s). 201 when a version was stored; 200 when the spec is byte for byte the current version and nothing changed.',
          params: IntegrationParams,
          body: PutIntegrationRequest,
          response: {
            200: Integration,
            201: Integration,
            ...reads,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            429: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(req.params.name, req.body, req.log, auditSourceFor(req)),
        ),
    );
    app.get(
      '/integrations',
      { schema: { tags: ['integrations'], response: { 200: IntegrationList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/integrations/:name',
      {
        schema: {
          tags: ['integrations'],
          params: IntegrationParams,
          response: { 200: Integration, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.name)),
    );
    app.get(
      '/integrations/:name/operations/:operation_id',
      {
        schema: {
          tags: ['integrations'],
          description:
            "One operation of the integration's current version, or of `version` when given (a step pins one). A step checks values only with params_check and output_check, in the input_schema grammar; the full schemas and defs are for the builder and docs.",
          params: IntegrationOperationParams,
          querystring: IntegrationOperationQuery,
          response: { 200: IntegrationOperation, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.operation(req.params.name, req.params.operation_id, req.query.version),
        ),
    );
    app.get(
      '/integrations/:name/diff',
      {
        schema: {
          tags: ['integrations'],
          description:
            'What changed between two stored versions (REQ-495): operations added, removed and changed, each change marked breaking when a step that worked against the older version can fail or misread against the newer. Defaults compare the current version with the one before it.',
          params: IntegrationParams,
          querystring: IntegrationDiffQuery,
          response: { 200: IntegrationDiff, ...reads, 429: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.diff(req.params.name, req.query.from, req.query.to)),
    );
  };
}
