import {
  ErrorBody,
  GitSourceResponse,
  NoBody,
  PutGitSourceRequest,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { GitSourceController } from '../controllers/git-source-controller.js';
import type { Actor } from '../lib/permissions.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const reads = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/** Who set a link, named as retry policies name their author (REQ-584). */
function authorOf(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return 'demo-token';
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

/** Workflows kept in Git (REQ-504). Production profile with RELAY_GIT_WORKFLOWS only. */
export function gitSourceRoutes(controller: GitSourceController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/git-source',
      {
        schema: {
          tags: ['workflows'],
          description:
            'The repository file that manages the workflow, or null. A managed workflow ' +
            'refuses definition edits that send no Relay-Git-Commit header.',
          params: WorkflowParams,
          response: { 200: GitSourceResponse, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/git-source',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Marks the workflow as managed by a file in a Git repository, or moves the link to ' +
            'a newer commit. `relay deploy` sets it after publishing from a Git checkout.',
          params: WorkflowParams,
          body: PutGitSourceRequest,
          response: { 200: GitSourceResponse, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(
            req.params.workflowId,
            req.body,
            authorOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
    app.delete(
      '/workflows/:workflowId/git-source',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Detaches the workflow from Git, so the console and the api may edit it again. ' +
            'The file in the repository is left as it is.',
          params: WorkflowParams,
          response: { 204: NoBody, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.params.workflowId, auditSourceFor(req))),
    );
  };
}
