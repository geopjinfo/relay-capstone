import {
  ApprovalList,
  ApprovalListQuery,
  ApprovalParams,
  DecisionResponse,
  ErrorBody,
  NoBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ApprovalController } from '../controllers/approval-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const decisionErrors = {
  ...always,
  400: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  415: ErrorBody,
};

/** Approvals (AC §4). Platform routes: behind the Bearer check. */
export function approvalRoutes(controller: ApprovalController): RouteRegistrar {
  return (app) => {
    app.get(
      '/approvals',
      {
        schema: {
          tags: ['approvals'],
          querystring: ApprovalListQuery,
          response: { 200: ApprovalList, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(req.query.status)),
    );
    for (const [verb, decision] of [
      ['approve', 'approved'],
      ['reject', 'rejected'],
    ] as const) {
      app.post(
        `/approvals/:approvalId/${verb}`,
        {
          schema: {
            tags: ['approvals'],
            params: ApprovalParams,
            // The smoke test sends Content-Type: application/json with no body (REQ-020).
            body: NoBody,
            response: { 200: DecisionResponse, ...decisionErrors },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.decide(req.params.approvalId, decision, req.log)),
      );
    }
  };
}
