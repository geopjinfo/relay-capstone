import {
  ErrorBody,
  PutSecretBindingsRequest,
  SecretBindingList,
  SecretBindingParams,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { SecretBindingController } from '../controllers/secret-binding-controller.js';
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
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody, 422: ErrorBody };

/** Who changed a binding, named as Git links name their author (REQ-504). */
function authorOf(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return 'demo-token';
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

/** Per-tenant secret bindings (REQ-384). Production profile with RELAY_SECRET_BINDINGS only. */
export function secretBindingRoutes(controller: SecretBindingController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/secret-bindings',
      {
        schema: {
          tags: ['workflows'],
          description:
            "Each tenant's secret bindings on the workflow: for a name the definition " +
            "references, the workspace secret a run started by that tenant's API key sends " +
            'instead. Names only, never a value.',
          params: WorkflowParams,
          response: { 200: SecretBindingList, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/secret-bindings/:tenant',
      {
        schema: {
          tags: ['workflows'],
          description:
            "Replaces one tenant's bindings with the map sent; an empty map removes them. " +
            'Each bound secret must have an active version. A run already queued keeps what ' +
            'its trigger pinned.',
          params: SecretBindingParams,
          body: PutSecretBindingsRequest,
          response: { 200: SecretBindingList, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(
            req.params.workflowId,
            req.params.tenant,
            req.body,
            authorOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
  };
}
