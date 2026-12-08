import {
  ErrorBody,
  NoBody,
  StepCommentCreateRequest,
  StepCommentListQuery,
  StepThread,
  StepThreadList,
  StepThreadParams,
  WorkflowParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { StepCommentController } from '../controllers/step-comment-controller.js';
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

// 4,000 characters of text, up to four bytes each, plus the JSON around them.
const COMMENT_BODY_BYTES = 20_480;

/**
 * Review comments on steps (REQ-331, RELAY_STEP_COMMENTS). Reading and writing them takes
 * workflows:read, so a reviewer who may not edit can still comment.
 */
export function stepCommentRoutes(controller: StepCommentController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/comments',
      {
        schema: {
          tags: ['comments'],
          description:
            'Every comment thread on the workflow, or on one step with `node_id`, oldest first, each with its replies. Resolved threads are included.',
          params: WorkflowParams,
          querystring: StepCommentListQuery,
          response: { 200: StepThreadList, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.list(req.params.workflowId, req.query.node_id, auditSourceFor(req)),
        ),
    );
    app.post(
      '/workflows/:workflowId/comments',
      {
        bodyLimit: COMMENT_BODY_BYTES,
        schema: {
          tags: ['comments'],
          description:
            'Starts a thread on a step of the saved workflow, or replies to `thread_id`. `@email` mentions a workspace member. Answers the whole thread. 409 `comment_limit_reached` past 1,000 comments.',
          params: WorkflowParams,
          body: StepCommentCreateRequest,
          response: { 201: StepThread, ...errors, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.add(req.params.workflowId, req.body, auditSourceFor(req)),
        ),
    );
    for (const [verb, resolved] of [
      ['resolve', true],
      ['reopen', false],
    ] as const) {
      app.post(
        `/workflows/:workflowId/comments/:threadId/${verb}`,
        {
          bodyLimit: EMPTY_BODY_BYTES,
          schema: {
            tags: ['comments'],
            description: resolved
              ? 'Marks the thread resolved; a resolved thread stays readable. Resolving one again changes nothing.'
              : 'Opens a resolved thread again. Reopening an open one changes nothing.',
            params: StepThreadParams,
            body: NoBody,
            response: { 200: StepThread, ...errors },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setResolved(
              req.params.workflowId,
              req.params.threadId,
              resolved,
              auditSourceFor(req),
            ),
          ),
      );
    }
  };
}
