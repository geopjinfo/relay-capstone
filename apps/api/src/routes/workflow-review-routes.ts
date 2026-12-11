import {
  ErrorBody,
  REVIEW_COMMENTS_MAX,
  REVIEW_LIST_MAX,
  ReviewComment,
  ReviewCommentList,
  ReviewCommentRequest,
  ReviewDecisionRequest,
  ReviewParams,
  WorkflowParams,
  WorkflowReview,
  WorkflowReviewList,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WorkflowReviewController } from '../controllers/workflow-review-controller.js';
import { DEMO_TOKEN_AUTHOR } from '../lib/actor-name.js';
import type { Actor } from '../lib/permissions.js';
import type { Reviewer } from '../controllers/workflow-review-controller.js';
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

/** The reviewer named the way decisions name their decider (REQ-214); only a session is a person. */
function reviewerOf(actor: Actor | undefined): Reviewer {
  if (actor === undefined || actor.kind === 'demo_token')
    return { id: DEMO_TOKEN_AUTHOR, person: false };
  return actor.kind === 'session'
    ? { id: actor.userId, person: true }
    : { id: actor.keyId, person: false };
}

/** Draft reviews (REQ-591). Production profile with RELAY_DRAFT_REVIEW only. */
export function workflowReviewRoutes(controller: WorkflowReviewController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/reviews',
      {
        schema: {
          tags: ['workflows'],
          description:
            "The workflow's draft reviews, newest first, each marked `current` when it covers " +
            'the stored draft as it is now, and whether publish needs an approved one.',
          params: WorkflowParams,
          response: { 200: WorkflowReviewList, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.list(req.params.workflowId, REVIEW_LIST_MAX)),
    );
    app.post(
      '/workflows/:workflowId/reviews',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Asks for a review of the stored draft. 201 for a new request; 200 with the open ' +
            'one when it already covers this draft. An open request on an older draft is ' +
            'withdrawn.',
          params: WorkflowParams,
          response: { 200: WorkflowReview, 201: WorkflowReview, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.request(
            req.params.workflowId,
            reviewerOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
    for (const [verb, verdict, description] of [
      [
        'approve',
        'approved',
        'Approves an open review. The reviewer must be a signed-in member other than the ' +
          'requester, and the draft must not have changed since the request (409 review_stale).',
      ],
      [
        'request-changes',
        'changes_requested',
        'Sends an open review back with an optional note. The reviewer must be a signed-in ' +
          'member other than the requester.',
      ],
    ] as const) {
      app.post(
        `/workflows/:workflowId/reviews/:reviewId/${verb}`,
        {
          schema: {
            tags: ['workflows'],
            description,
            params: ReviewParams,
            body: ReviewDecisionRequest,
            response: { 200: WorkflowReview, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.decide(
              req.params.workflowId,
              req.params.reviewId,
              verdict,
              req.body.note,
              reviewerOf(actorOf(req)),
              auditSourceFor(req),
            ),
          ),
      );
    }
    app.post(
      '/workflows/:workflowId/reviews/:reviewId/withdraw',
      {
        schema: {
          tags: ['workflows'],
          description: 'Withdraws an open review; only its requester can.',
          params: ReviewParams,
          response: { 200: WorkflowReview, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.withdraw(
            req.params.workflowId,
            req.params.reviewId,
            reviewerOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
    app.get(
      '/workflows/:workflowId/reviews/:reviewId/comments',
      {
        schema: {
          tags: ['workflows'],
          description: "A review's comments, oldest first, each on the whole draft or one node.",
          params: ReviewParams,
          response: { 200: ReviewCommentList, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.comments(
            req.params.workflowId,
            req.params.reviewId,
            REVIEW_COMMENTS_MAX,
          ),
        ),
    );
    app.post(
      '/workflows/:workflowId/reviews/:reviewId/comments',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Comments on a review, on the whole draft or on one node of the stored draft. Needs ' +
            'a signed-in member; a review holds at most 500 comments.',
          params: ReviewParams,
          body: ReviewCommentRequest,
          response: { 201: ReviewComment, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.comment(
            req.params.workflowId,
            req.params.reviewId,
            req.body.node_id,
            req.body.body,
            reviewerOf(actorOf(req)),
            auditSourceFor(req),
          ),
        ),
    );
  };
}
