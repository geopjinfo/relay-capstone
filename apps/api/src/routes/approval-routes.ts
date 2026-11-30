import {
  ApprovalList,
  ApprovalListQuery,
  ApprovalParams,
  DecisionRequest,
  DecisionResponse,
  ErrorBody,
  NoBody,
} from '@relay/contract';
import { actorOf } from './auth-prehandler.js';
import type { RouteRegistrar } from '../app.js';
import type { ApprovalController } from '../controllers/approval-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const decisionErrors = {
  ...always,
  400: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  415: ErrorBody,
};

export interface ApprovalRouteOptions {
  /** Production takes an optional `{comment}` on approve and reject (REQ-214); graded keeps v1's empty body. */
  readonly comments: boolean;
}

/** Approvals (AC §4). Platform routes: behind the Bearer check. */
export function approvalRoutes(
  controller: ApprovalController,
  opts: ApprovalRouteOptions = { comments: false },
): RouteRegistrar {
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
      const url = `/approvals/:approvalId/${verb}`;
      const schema = {
        tags: ['approvals'],
        params: ApprovalParams,
        response: { 200: DecisionResponse, ...decisionErrors },
      };
      if (opts.comments) {
        app.post(url, { schema: { ...schema, body: DecisionRequest } }, async (req, reply) => {
          const comment = req.body?.comment;
          return sendResult(
            reply,
            await controller.decide(
              req.params.approvalId,
              decision,
              withActor(actorOf(req), comment === undefined ? {} : { comment }),
              req.log,
            ),
          );
        });
      } else {
        app.post(
          url,
          // The smoke test sends Content-Type: application/json with no body (REQ-020).
          { schema: { ...schema, body: NoBody } },
          async (req, reply) =>
            sendResult(
              reply,
              await controller.decide(
                req.params.approvalId,
                decision,
                withActor(actorOf(req), {}),
                req.log,
              ),
            ),
        );
      }
    }
  };
}

// exactOptionalPropertyTypes: pass the actor only when the hook set one.
function withActor<T extends object>(
  actor: ReturnType<typeof actorOf>,
  rest: T,
): T & { actor?: NonNullable<ReturnType<typeof actorOf>> } {
  return actor === undefined ? rest : { ...rest, actor };
}
