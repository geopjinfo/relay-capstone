import {
  ErrorBody,
  NoBody,
  TeamsLink,
  TeamsLinkConfirm,
  TeamsLinkList,
  TeamsLinkParams,
  TeamsLinkPreview,
  TeamsLinkRequest,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { TeamsLinkController } from '../controllers/teams-link-controller.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const tags = ['teams'];

// A link joins a Teams account to a person, so only a signed-in person can make or see one.
const sessionRequired = toErrorResult({
  code: 'forbidden',
  message: 'Linking a Teams account requires a signed-in session',
});

/**
 * The signed-in user's Teams links (REQ-462). Registered only with `RELAY_TEAMS_APPROVALS` on,
 * so neither profile's default route set changes.
 */
export function teamsLinkRoutes(controller: TeamsLinkController): RouteRegistrar {
  return (app) => {
    // A POST so the code stays out of URLs and access logs; it spends nothing.
    app.post(
      '/teams/links/preview',
      {
        schema: {
          tags,
          description:
            'Whose Teams account a code would link to you, without using it. Show it and ask ' +
            'for a confirm: a link someone else sent you would let their Teams account act as you.',
          body: TeamsLinkRequest,
          response: {
            200: TeamsLinkPreview,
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
      '/teams/links',
      {
        schema: {
          tags,
          description:
            'Spend the one-time code from the link Relay sent in Teams, with the account its ' +
            'preview showed, so that Teams account approves and rejects as you. A code works ' +
            'once, for 10 minutes.',
          body: TeamsLinkConfirm,
          response: { 201: TeamsLink, ...always, 400: ErrorBody, 415: ErrorBody, 422: ErrorBody },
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
      '/teams/links',
      { schema: { tags, response: { 200: TeamsLinkList, ...always } } },
      async (req, reply) => {
        const actor = actorOf(req);
        if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.list(actor.userId));
      },
    );
    app.delete(
      '/teams/links/:tenantId/:aadObjectId',
      {
        schema: {
          tags,
          params: TeamsLinkParams,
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
            req.params.tenantId,
            req.params.aadObjectId,
            req.log,
            auditSourceFor(req),
          ),
        );
      },
    );
  };
}
