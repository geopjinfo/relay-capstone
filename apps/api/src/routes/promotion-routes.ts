import {
  EnvironmentResponse,
  ErrorBody,
  NoBody,
  PromotionBundle,
  PromotionPreview,
  PromotionPreviewRequest,
  PromotionPublishRequest,
  VersionParams,
  Workflow,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { PromotionController } from '../controllers/promotion-controller.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const writes = {
  ...always,
  400: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  422: ErrorBody,
};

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
          response: { 200: PromotionBundle, ...writes },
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
    app.post(
      '/workflows/:workflowId/promotions/preview',
      {
        schema: {
          tags: ['promotions'],
          description:
            'Checks a promotion bundle against this deployment without writing: the hash, that ' +
            'it comes from an earlier environment, the structural changes from the serving ' +
            'version, which secret and connection names exist here, and whether a Git link or ' +
            'a missing webhook secret blocks publish.',
          params: WorkflowParams,
          body: PromotionPreviewRequest,
          response: { 200: PromotionPreview, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.preview(req.params.workflowId, req.body.bundle)),
    );
    app.post(
      '/workflows/:workflowId/promotions/publish',
      {
        schema: {
          tags: ['promotions'],
          description:
            'Publishes a promotion bundle here through the normal publish path, so it serves as ' +
            'the next version. Needs approvals:decide on the workflow besides workflows:publish. ' +
            'Refused while a secret or connection name is missing (422 promotion_refused), or ' +
            'when the serving version is no longer expected_version (409 workflow_changed). ' +
            'Audited as promotion_published.',
          params: WorkflowParams,
          body: PromotionPublishRequest,
          response: { 200: Workflow, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.publish(req.params.workflowId, req.body, {
            actor: actorOf(req),
            log: req.log,
            source: auditSourceFor(req),
            clientIp: req.ip,
          }),
        ),
    );
  };
}
