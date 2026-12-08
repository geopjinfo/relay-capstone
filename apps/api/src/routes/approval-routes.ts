import {
  Approval,
  ApprovalContextHeaders,
  ApprovalReceiptChain,
  ApprovalListQuery,
  ApprovalListResponse,
  DEFAULT_PAGE_SIZE,
  ApprovalParams,
  DecisionFormRequest,
  DecisionRequest,
  DecisionResponse,
  ErrorBody,
  NoBody,
  ProductionApproval,
  ProductionApprovalListResponse,
  ProductionDecisionResponse,
  RunParams,
} from '@relay/contract';
import { auditSourceFor } from './audit-source.js';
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
  /**
   * Production takes an optional `{comment}` on approve and reject (REQ-214), and its answers may
   * say a decision came from Slack (REQ-461); graded keeps v1's empty body and shapes.
   */
  readonly comments: boolean;
  /** RELAY_APPROVAL_POLICIES: the body also takes `form`, so 422 is declared (REQ-287 part two). */
  readonly forms?: boolean;
  /**
   * RELAY_APPROVAL_RECEIPTS (REQ-383), production only: approve and reject read
   * Relay-Context-SHA256, and a run's receipt chain is served. Off, the header is never read.
   */
  readonly receipts?: boolean;
}

/** Approvals (AC §4). Platform routes: behind the Bearer check. */
export function approvalRoutes(
  controller: ApprovalController,
  opts: ApprovalRouteOptions = { comments: false },
): RouteRegistrar {
  // Production answers may name Slack as the way a decision came (REQ-461); graded keeps v1's.
  const shapes = opts.comments
    ? {
        approval: ProductionApproval,
        list: ProductionApprovalListResponse,
        decided: ProductionDecisionResponse,
      }
    : { approval: Approval, list: ApprovalListResponse, decided: DecisionResponse };
  // Production only, so graded never reads the header and never answers a new 400 for it.
  const receipts = opts.comments && opts.receipts === true;
  const contextOf = (headers: Readonly<Record<string, unknown>>): { contextSha256?: string } => {
    if (!receipts) return {};
    // The schema already checked its form; a repeated header arrives joined and fails there.
    const value = headers['relay-context-sha256'];
    return typeof value === 'string' ? { contextSha256: value } : {};
  };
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
          response: { 200: shapes.list, 400: ErrorBody, ...always },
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
          response: { 200: shapes.approval, 400: ErrorBody, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.approvalId)),
    );
    for (const [verb, decision] of [
      ['approve', 'approved'],
      ['reject', 'rejected'],
    ] as const) {
      const url = `/approvals/:approvalId/${verb}`;
      const schema = {
        tags: ['approvals'],
        params: ApprovalParams,
        ...(receipts ? { headers: ApprovalContextHeaders } : {}),
        response: { 200: shapes.decided, ...decisionErrors },
      };
      if (opts.comments && opts.forms === true) {
        app.post(
          url,
          {
            schema: {
              ...schema,
              description:
                "A gate whose policy has a form_schema needs `form`; answers that don't match it " +
                'are a 422 `input_invalid` naming the first field that fails as `form.<field>`.',
              body: DecisionFormRequest,
              response: { ...schema.response, 422: ErrorBody },
            },
          },
          async (req, reply) => {
            const comment = req.body?.comment;
            const form = req.body?.form;
            return sendResult(
              reply,
              await controller.decide(
                req.params.approvalId,
                decision,
                withActor(actorOf(req), {
                  ...(comment === undefined ? {} : { comment }),
                  ...(form === undefined ? {} : { form }),
                  ...contextOf(req.headers),
                }),
                req.log,
                auditSourceFor(req),
              ),
            );
          },
        );
      } else if (opts.comments) {
        app.post(url, { schema: { ...schema, body: DecisionRequest } }, async (req, reply) => {
          const comment = req.body?.comment;
          return sendResult(
            reply,
            await controller.decide(
              req.params.approvalId,
              decision,
              withActor(actorOf(req), {
                ...(comment === undefined ? {} : { comment }),
                ...contextOf(req.headers),
              }),
              req.log,
              auditSourceFor(req),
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
                auditSourceFor(req),
              ),
            ),
        );
      }
    }
    if (receipts) {
      app.get(
        '/runs/:runId/approval-receipts',
        {
          schema: {
            tags: ['approvals'],
            description:
              "The run's approval decisions as a hash chain, oldest first (REQ-383). " +
              'chain_consistent recomputes every link; each receipt_sha256 is also in its ' +
              'decision audit row.',
            params: RunParams,
            response: { 200: ApprovalReceiptChain, 400: ErrorBody, 404: ErrorBody, ...always },
          },
        },
        async (req, reply) => sendResult(reply, await controller.receipts(req.params.runId)),
      );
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
