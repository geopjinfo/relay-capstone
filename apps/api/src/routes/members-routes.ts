import { z } from 'zod';
import {
  CSRF_HEADER,
  ErrorBody,
  InviteAccept,
  InviteCreated,
  InviteWrite,
  MemberParams,
  MemberRoleWrite,
  NoBody,
  WorkspaceMember,
  WorkspaceMembers,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { createMembersController } from '../controllers/members-controller.js';
import { sessionCookieSent, sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { actorOf, csrfHeaderOk } from './auth-prehandler.js';
import { auditSourceFor, authTrailFor } from './audit-source.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

type MembersController = ReturnType<typeof createMembersController>;
const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  409: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};
const writes = { ...errors, 413: ErrorBody, 415: ErrorBody };
const tags = ['members'];
const csrfHeaders = z.looseObject({ [CSRF_HEADER]: z.literal('1') });
const acceptDenied = toErrorResult({
  code: 'forbidden',
  message: 'Accepting an invitation requires a session cookie and x-relay-csrf: 1',
});

export function membersRoutes(controller: MembersController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workspace/members',
      { schema: { tags, response: { 200: WorkspaceMembers, ...errors } } },
      async (req, reply) => sendResult(reply, await controller.list(actorOf(req))),
    );
    app.patch(
      '/workspace/members/:userId',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          headers: csrfHeaders,
          params: MemberParams,
          body: MemberRoleWrite,
          response: { 200: WorkspaceMember, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.change(
            actorOf(req),
            auditSourceFor(req),
            req.params.userId,
            req.body.role,
          ),
        ),
    );
    app.delete(
      '/workspace/members/:userId',
      {
        schema: {
          tags,
          headers: csrfHeaders,
          params: MemberParams,
          response: { 204: NoBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.remove(actorOf(req), auditSourceFor(req), req.params.userId),
        ),
    );
    app.post(
      '/workspace/invites',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          headers: csrfHeaders,
          body: InviteWrite,
          response: { 201: InviteCreated, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.issue(actorOf(req), auditSourceFor(req), req.body)),
    );
  };
}

/**
 * Acceptance verifies a session directly because its user may have no workspace role yet, so it
 * records its own auth failures as the platform hook does for other routes (REQ-216).
 */
export function inviteAcceptanceRoute(
  controller: MembersController,
  opts: { readonly events?: SecurityEventSink } = {},
): RouteRegistrar {
  return (app) => {
    app.post(
      '/workspace/invites/accept',
      {
        bodyLimit: SMALL_BODY_BYTES,
        onRequest(req, reply, done) {
          void reply.header('cache-control', 'private, no-store');
          if (req.headers.authorization !== undefined) {
            opts.events?.record(req, 'bearer_rejected', { reason: 'invite_accept' });
            sendResult(reply, acceptDenied);
            return;
          }
          if (!csrfHeaderOk(req)) {
            opts.events?.record(req, 'csrf_rejected', { reason: 'invite_accept' });
            sendResult(reply, acceptDenied);
            return;
          }
          done();
        },
        schema: {
          tags,
          headers: csrfHeaders,
          body: InviteAccept,
          response: { 201: WorkspaceMember, ...writes },
        },
      },
      async (req, reply) => {
        const result = await controller.accept({
          cookie: req.headers.cookie,
          token: req.body.token,
          trail: authTrailFor(req),
        });
        const cookie = req.headers.cookie;
        const code = 'error' in result.body ? result.body.error.code : undefined;
        // No cookie at all is a plain 401 and no event, as in the platform hook.
        if (code === 'unauthorized' && sessionCookieSent(cookie)) {
          opts.events?.record(req, 'session_rejected', {
            reason: sessionTokenFrom(cookie) === null ? 'malformed_cookie' : 'no_active_session',
          });
        } else if (code === 'forbidden') {
          opts.events?.record(req, 'session_forbidden', { reason: 'invite_email_unverified' });
        } else if (code !== undefined && ERROR_STATUS[code] === ERROR_STATUS.forbidden) {
          opts.events?.record(req, 'session_forbidden', { reason: code });
        }
        return sendResult(reply, result);
      },
    );
  };
}
