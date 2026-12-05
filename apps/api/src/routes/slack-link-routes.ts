import {
  ErrorBody,
  NoBody,
  SlackLink,
  SlackLinkList,
  SlackLinkParams,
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
    app.post(
      '/slack/links',
      {
        schema: {
          tags,
          description:
            'Spend the one-time code from the link Relay posted in Slack, so that Slack account ' +
            'approves and rejects as you. A code works once, for 10 minutes.',
          body: SlackLinkRequest,
          response: { 201: SlackLink, ...always, 400: ErrorBody, 415: ErrorBody, 422: ErrorBody },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(
          reply,
          await controller.link(actor.userId, req.body.code, req.log, auditSourceFor(req)),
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
