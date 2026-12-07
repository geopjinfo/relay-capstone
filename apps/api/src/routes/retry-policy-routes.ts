import {
  ErrorBody,
  PutRetryPolicyRequest,
  RetryPolicy,
  RetryPolicyList,
  RetryPolicyParams,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { RetryPolicyController } from '../controllers/retry-policy-controller.js';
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
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody };

/** Who wrote a policy version, named as approval policies name theirs (REQ-287). */
function authorOf(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return 'demo-approver';
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

/** Node retry policies (REQ-584). Production profile with RELAY_RETRY_POLICIES only. */
export function retryPolicyRoutes(controller: RetryPolicyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/retry-policies',
      {
        schema: {
          tags: ['workflows'],
          description: "Each step's newest retry policy version on the workflow.",
          params: WorkflowParams,
          response: { 200: RetryPolicyList, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/retry-policies/:nodeId',
      {
        schema: {
          tags: ['workflows'],
          description:
            "Appends the next version of a step's retry policy. A run follows the newest " +
            'version created before it started, so runs already going keep theirs. A step ' +
            'with no policy retries by the worker-wide rule.',
          params: RetryPolicyParams,
          body: PutRetryPolicyRequest,
          response: { 200: RetryPolicy, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(
            req.params.workflowId,
            req.params.nodeId,
            req.body,
            authorOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
  };
}
