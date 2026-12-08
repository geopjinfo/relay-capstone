import {
  EnvironmentResponse,
  ErrorBody,
  NoBody,
  PromotionBundle,
  VersionParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { PromotionController } from '../controllers/promotion-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * Promotion between deployments (REQ-590). Production profile with RELAY_PROMOTIONS only, so the
 * graded route set and OpenAPI stay v1's.
 */
export function promotionRoutes(controller: PromotionController): RouteRegistrar {
  return (app) => {
    app.get(
      '/environment',
      {
        schema: {
          tags: ['promotions'],
          description: "This deployment's place on the release path (RELAY_ENVIRONMENT).",
          response: { 200: EnvironmentResponse, ...always },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.environment()),
    );
    app.post(
      '/workflows/:workflowId/versions/:version/export',
      {
        schema: {
          tags: ['promotions'],
          description:
            'Exports a published version for promotion to a later environment: the definition ' +
            'without its webhook secret, its sha256, and the secret and connection names the ' +
            'target needs. A credential header holding a value, a credential query key or ' +
            'userinfo in a url is refused (422 promotion_refused). Audited as promotion_exported.',
          params: VersionParams,
          body: NoBody,
          response: {
            200: PromotionBundle,
            ...always,
            400: ErrorBody,
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.exportVersion(
            req.params.workflowId,
            req.params.version,
            auditSourceFor(req),
          ),
        ),
    );
  };
}
