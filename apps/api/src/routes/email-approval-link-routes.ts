import {
  EmailApprovalLinkConfirm,
  EmailApprovalLinkPreview,
  EmailApprovalLinkRequest,
  ErrorBody,
  ProductionDecisionResponse,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { EmailApprovalLinkController } from '../controllers/email-approval-link-controller.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const tags = ['approvals'];

// The link belongs to the person it was emailed to, so only their own sign-in can use it.
const sessionRequired = toErrorResult({
  code: 'forbidden',
  message: 'An approval email link needs a signed-in session',
});

/**
 * Approval email links (REQ-464). Both are POSTs, so opening a link or a mail scanner fetching it
 * decides nothing. Registered only with `RELAY_EMAIL_APPROVALS` on.
 */
export function emailApprovalLinkRoutes(controller: EmailApprovalLinkController): RouteRegistrar {
  return (app) => {
    app.post(
      '/approvals/email-links/preview',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          description:
            'What an approval email link would decide, without deciding. Show it and ask for a confirm. ' +
            'Only the signed-in person the email went to may use the link.',
          body: EmailApprovalLinkRequest,
          response: {
            200: EmailApprovalLinkPreview,
            ...always,
            400: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.preview(req.body.token, actor));
      },
    );
    app.post(
      '/approvals/email-links/confirm',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          description:
            "Decide the approval an email link names, as the signed-in person it was sent to, through the same checks as the console's Approve and Reject.",
          body: EmailApprovalLinkConfirm,
          response: {
            200: ProductionDecisionResponse,
            ...always,
            400: ErrorBody,
            404: ErrorBody,
            409: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(
          reply,
          await controller.confirm(
            req.body.token,
            { comment: req.body.comment, form: req.body.form },
            actor,
            req.log,
            auditSourceFor(req),
          ),
        );
      },
    );
  };
}
