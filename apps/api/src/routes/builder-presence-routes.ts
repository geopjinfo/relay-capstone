import {
  BuilderLockRequest,
  BuilderPresence,
  ErrorBody,
  NoBody,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { BuilderPresenceController } from '../controllers/builder-presence-controller.js';
import { auditSourceFor } from './audit-source.js';
import { EMPTY_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

// The lock body is one optional boolean.
const LOCK_BODY_BYTES = 1_024;

/**
 * Builder presence (REQ-330, RELAY_BUILDER_PRESENCE). The lock is soft: saves, commits and
 * publishes never read it, so it warns a second editor and can always be taken over.
 */
export function builderPresenceRoutes(controller: BuilderPresenceController): RouteRegistrar {
  return (app) => {
    app.put(
      '/workflows/:workflowId/builder/presence',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            'Heartbeat from an open builder tab: says the caller is here and answers who else is (seen in the last 30 seconds) and who holds the edit lock. Send it every `heartbeat_seconds`.',
          params: WorkflowParams,
          body: NoBody,
          response: { 200: BuilderPresence, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.heartbeat(req.params.workflowId, auditSourceFor(req))),
    );
    app.delete(
      '/workflows/:workflowId/builder/presence',
      {
        schema: {
          tags: ['builder'],
          description: 'The tab closed: drops the caller from the list and lets go of its lock.',
          params: WorkflowParams,
          response: { 204: NoBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.leave(req.params.workflowId, auditSourceFor(req))),
    );
    app.put(
      '/workflows/:workflowId/builder/lock',
      {
        bodyLimit: LOCK_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            'Takes or extends the soft edit lock for 30 seconds while the caller edits. When someone else holds it, nothing changes unless `take_over` is true; the answer says who holds it either way. Never blocks a save.',
          params: WorkflowParams,
          body: BuilderLockRequest,
          response: { 200: BuilderPresence, ...errors, 413: ErrorBody, 415: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.edit(
            req.params.workflowId,
            auditSourceFor(req),
            req.body.take_over === true,
          ),
        ),
    );
  };
}
