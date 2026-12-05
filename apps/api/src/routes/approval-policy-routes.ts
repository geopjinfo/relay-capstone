import {
  ApprovalParams,
  ApprovalPolicy,
  ApprovalPolicyList,
  ApprovalPolicyParams,
  ApprovalVotes,
  ErrorBody,
  PutApprovalPolicyRequest,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ApprovalPolicyController } from '../controllers/approval-policy-controller.js';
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

/** Who wrote a policy version, named the way decisions name their decider (REQ-214). */
function authorOf(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return 'demo-approver';
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

/**
 * Approval policies per gate and a gate's votes (REQ-287). Production profile with
 * RELAY_APPROVAL_POLICIES only; the decision routes stay where they are.
 */
export function approvalPolicyRoutes(controller: ApprovalPolicyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/approval-policies',
      {
        schema: {
          tags: ['approvals'],
          description: "Each gate's newest approval policy version on the workflow.",
          params: WorkflowParams,
          response: { 200: ApprovalPolicyList, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/approval-policies/:nodeId',
      {
        schema: {
          tags: ['approvals'],
          description:
            "Appends the next version of a gate's policy. A run follows the newest version " +
            'created before it started, so runs already going keep theirs. A form_schema outside ' +
            'the input_schema grammar is a 422 `invalid_input_schema`.',
          params: ApprovalPolicyParams,
          body: PutApprovalPolicyRequest,
          response: { 200: ApprovalPolicy, ...writes, 422: ErrorBody },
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
    app.get(
      '/approvals/:approvalId/votes',
      {
        schema: {
          tags: ['approvals'],
          description:
            "The gate's approve votes, form answers, and the policy version its run follows.",
          params: ApprovalParams,
          response: { 200: ApprovalVotes, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.votes(req.params.approvalId)),
    );
  };
}
