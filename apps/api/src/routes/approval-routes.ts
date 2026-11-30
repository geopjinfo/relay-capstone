import {
  Approval,
  ApprovalListQuery,
  ApprovalListResponse,
  DEFAULT_PAGE_SIZE,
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
          description:
            'Without limit or cursor, the v1 list: at most 200, pending oldest first, the rest ' +
            'newest first. With either, { approvals, next_cursor } keyset paged in the same ' +
            'order with nothing cut off; a cursor works only with the status it came from.',
          querystring: ApprovalListQuery,
          response: { 200: ApprovalListResponse, 400: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        const { status, limit, cursor } = req.query;
        // Only a paging parameter changes the shape, so v1 callers keep the plain list.
        if (limit === undefined && cursor === undefined)
          return sendResult(reply, await controller.list(status));
        return sendResult(
          reply,
          await controller.listPage({
            limit: limit ?? DEFAULT_PAGE_SIZE,
            ...(status === undefined ? {} : { status }),
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
      },
    );
    app.get(
      '/approvals/:approvalId',
      {
        schema: {
          tags: ['approvals'],
          params: ApprovalParams,
          response: { 200: Approval, 400: ErrorBody, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.approvalId)),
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
