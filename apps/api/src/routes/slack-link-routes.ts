import {
  ErrorBody,
  NoBody,
  SlackLink,
  SlackLinkConfirm,
  SlackLinkList,
  SlackLinkParams,
  SlackLinkPreview,
  SlackLinkRequest,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { SlackLinkController } from '../controllers/slack-link-controller.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const tags = ['slack'];

// A link joins a Slack account to a person, so only a signed-in person can make or see one.
const sessionRequired = toErrorResult({
  code: 'forbidden',
  message: 'Linking a Slack account requires a signed-in session',
});

/**
 * The signed-in user's Slack links (REQ-461). Registered only with `RELAY_SLACK_APPROVALS` on,
 * so neither profile's default route set changes.
 */
export function slackLinkRoutes(controller: SlackLinkController): RouteRegistrar {
  return (app) => {
    // A POST so the code stays out of URLs and access logs; it spends nothing.
    app.post(
      '/slack/links/preview',
      {
        schema: {
          tags,
          description:
            'Whose Slack account a code would link to you, without using it. Show it and ask ' +
            'for a confirm: a link someone else sent you would let their Slack account act as you.',
          body: SlackLinkRequest,
          response: {
            200: SlackLinkPreview,
            ...always,
            400: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.preview(req.body.code));
      },
    );
    app.post(
      '/slack/links',
      {
        schema: {
          tags,
          description:
            'Spend the one-time code from the link Relay posted in Slack, so that Slack account ' +
            'approves and rejects as you. A code works once, for 10 minutes.',
          body: SlackLinkConfirm,
          response: { 201: SlackLink, ...always, 400: ErrorBody, 415: ErrorBody, 422: ErrorBody },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(
          reply,
          await controller.link(actor.userId, req.body, req.log, auditSourceFor(req)),
        );
      },
    );
    app.get(
      '/slack/links',
      { schema: { tags, response: { 200: SlackLinkList, ...always } } },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.list(actor.userId));
      },
    );
    app.delete(
      '/slack/links/:teamId/:slackUserId',
      {
        schema: {
          tags,
          params: SlackLinkParams,
          body: NoBody,
          response: { 204: NoBody, ...always, 400: ErrorBody, 404: ErrorBody },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(
          reply,
          await controller.unlink(
            actor.userId,
            req.params.teamId,
            req.params.slackUserId,
            req.log,
            auditSourceFor(req),
          ),
        );
      },
    );
  };
}
