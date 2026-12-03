import {
  DiffQuery,
  ErrorBody,
  NoBody,
  VersionDetail,
  VersionList,
  VersionListQuery,
  VersionParams,
  Workflow,
  WorkflowDiff,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { VersionController } from '../controllers/version-controller.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };

/** The default history page. */
const VERSION_PAGE_DEFAULT = 50;

/**
 * Version history, structural diff and rollback (REQ-221). Production profile only, so the graded
 * route set and OpenAPI stay v1's (D-284).
 */
export function versionRoutes(controller: VersionController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/versions',
      {
        schema: {
          tags: ['versions'],
          description: 'The published versions, newest first, and which one serves.',
          params: WorkflowParams,
          querystring: VersionListQuery,
          response: { 200: VersionList, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.list(req.params.workflowId, {
            limit: req.query.limit ?? VERSION_PAGE_DEFAULT,
            ...(req.query.before === undefined ? {} : { before: req.query.before }),
          }),
        ),
    );
    app.get(
      '/workflows/:workflowId/versions/:version',
      {
        schema: {
          tags: ['versions'],
          params: VersionParams,
          response: { 200: VersionDetail, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.get(req.params.workflowId, req.params.version)),
    );
    app.get(
      '/workflows/:workflowId/diff',
      {
        schema: {
          tags: ['versions'],
          description:
            'The structural changes from one version, or the draft, to another: nodes matched by id, secrets redacted.',
          params: WorkflowParams,
          querystring: DiffQuery,
          response: { 200: WorkflowDiff, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.diff(req.params.workflowId, req.query.from, req.query.to),
        ),
    );
    app.post(
      '/workflows/:workflowId/versions/:version/rollback',
      {
        schema: {
          tags: ['versions'],
          description:
            "Publishes the version's definition again as the next version, through the same checks as publish. A pending draft is replaced.",
          params: VersionParams,
          body: NoBody,
          response: {
            200: Workflow,
            ...reads,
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
          await controller.rollback(
            req.params.workflowId,
            req.params.version,
            req.log,
            auditSourceFor(req),
            actorOf(req),
            req.ip,
          ),
        ),
    );
  };
}
