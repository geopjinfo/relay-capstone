import { z } from 'zod';
import {
  ErrorBody,
  MyOrgs,
  NoBody,
  InvitePreview,
  OrgCreate,
  OrgInvite,
  OrgInviteCreate,
  OrgMember,
  OrgMemberParams,
  OrgMemberRemoval,
  OrgMembers,
  OrgMemberUpdate,
  OrgUpdate,
  OrgUsage,
  OwnershipTransfer,
  OrgWorkspace,
  OrgWorkspaces,
  SlugCheck,
  SlugCheckQuery,
  SwitcherOrg,
  WorkspaceCreate,
  WorkspaceUpdate,
} from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OrgController } from '../controllers/org-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { EMPTY_BODY_BYTES, SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const reads = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 404: ErrorBody, 500: ErrorBody };
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody, 503: ErrorBody };
// Path slugs are checked by the database lookup; this only bounds them.
const OrgParams = z.strictObject({ slug: z.string().min(1).max(100) });
const WorkspaceParams = OrgParams.extend({ workspaceSlug: z.string().min(1).max(100) });
const InviteParams = OrgParams.extend({ inviteId: z.string().min(1).max(64) });
// Any text: a malformed link is a 404 like an unknown one, so the answer says nothing more.
const InviteTokenParams = z.strictObject({ token: z.string().min(1).max(100) });

/**
 * The switcher's org routes (REQ-730, REQ-731): production only, both tenancy modes. They act
 * on the signed-in person and need no workspace header, so like the account routes they read
 * the session cookie in a plugin scope of their own whose hook makes every unsafe request carry
 * the CSRF header (REQ-217).
 */
export function orgRoutes(
  controller: OrgController,
  opts: {
    readonly events?: SecurityEventSink;
    /** False where invites aren't offered: their routes answer 404 before the body is read. */
    readonly invites?: boolean;
  } = {},
): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      app.addHook('onRequest', async (req, reply) => {
        if (csrfHeaderOk(req)) return;
        opts.events?.record(req, 'csrf_rejected', { reason: 'org_route' });
        await reply.code(ERROR_STATUS.forbidden).send(
          errorBody({
            code: 'forbidden',
            message: 'This request needs the x-relay-csrf: 1 header',
          }),
        );
      });
      app.get(
        '/me/orgs',
        { schema: { tags: ['orgs'], response: { 200: MyOrgs, ...reads } } },
        async (req, reply) =>
          sendResult(reply, await controller.myOrgs(sessionTokenFrom(req.headers.cookie))),
      );
      app.get(
        '/slugs/check',
        {
          schema: {
            tags: ['orgs'],
            querystring: SlugCheckQuery,
            response: { 200: SlugCheck, ...reads },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.checkSlug(sessionTokenFrom(req.headers.cookie), req.query),
          ),
      );
      app.post(
        '/orgs',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: { tags: ['orgs'], body: OrgCreate, response: { 201: SwitcherOrg, ...writes } },
        },
        async (req, reply) => sendResult(reply, await controller.createOrg(token(req), req.body)),
      );
      app.patch(
        '/orgs/:slug',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: OrgUpdate,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.updateOrg(token(req), req.params.slug, req.body)),
      );
      app.get(
        '/orgs/:slug/workspaces',
        {
          schema: { tags: ['orgs'], params: OrgParams, response: { 200: OrgWorkspaces, ...reads } },
        },
        async (req, reply) =>
          sendResult(reply, await controller.listWorkspaces(token(req), req.params.slug)),
      );
      app.post(
        '/orgs/:slug/workspaces',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: WorkspaceCreate,
            response: { 201: OrgWorkspace, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.createWorkspace(token(req), req.params.slug, req.body),
          ),
      );
      app.patch(
        '/orgs/:slug/workspaces/:workspaceSlug',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: WorkspaceParams,
            body: WorkspaceUpdate,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.updateWorkspace(
              token(req),
              req.params.slug,
              req.params.workspaceSlug,
              req.body,
            ),
          ),
      );
      for (const [action, archived] of [
        ['archive', true],
        ['unarchive', false],
      ] as const) {
        app.post(
          `/orgs/:slug/workspaces/:workspaceSlug/${action}`,
          {
            bodyLimit: EMPTY_BODY_BYTES,
            schema: {
              tags: ['orgs'],
              params: WorkspaceParams,
              response: { 204: NoBody, ...writes },
            },
          },
          async (req, reply) =>
            sendResult(
              reply,
              await controller.updateWorkspace(
                token(req),
                req.params.slug,
                req.params.workspaceSlug,
                { archived },
              ),
            ),
        );
      }
      app.get(
        '/orgs/:slug/members',
        { schema: { tags: ['orgs'], params: OrgParams, response: { 200: OrgMembers, ...reads } } },
        async (req, reply) =>
          sendResult(reply, await controller.listMembers(token(req), req.params.slug)),
      );
      app.patch(
        '/orgs/:slug/members/:userId',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgMemberParams,
            body: OrgMemberUpdate,
            response: { 200: OrgMember, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.updateMember(token(req), req.params.slug, req.params.userId, req.body),
          ),
      );
      // Naming yourself leaves the org.
      app.delete(
        '/orgs/:slug/members/:userId',
        {
          bodyLimit: EMPTY_BODY_BYTES,
          schema: { tags: ['orgs'], params: OrgMemberParams, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.removeMember(token(req), req.params.slug, req.params.userId),
          ),
      );
      // The confirm dialog's facts: waiting approvals and keys this removal touches (REQ-733).
      app.get(
        '/orgs/:slug/members/:userId/removal',
        {
          schema: {
            tags: ['orgs'],
            params: OrgMemberParams,
            response: { 200: OrgMemberRemoval, ...reads },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.memberRemoval(token(req), req.params.slug, req.params.userId),
          ),
      );
      // Undo for a removal in the last 15 minutes.
      app.post(
        '/orgs/:slug/members/:userId/restore',
        {
          bodyLimit: EMPTY_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgMemberParams,
            response: { 200: OrgMember, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.restoreMember(token(req), req.params.slug, req.params.userId),
          ),
      );
      // Invites (REQ-732): the link goes by email only, never in the answer.
      const invitesAbsent = async (_req: FastifyRequest, reply: FastifyReply) => {
        if (opts.invites === true) return;
        await reply.code(ERROR_STATUS.not_found).send(
          errorBody({
            code: 'not_found',
            message: 'Invites need multi mode and RELAY_PUBLIC_URL',
          }),
        );
      };
      app.post(
        '/orgs/:slug/invites',
        {
          onRequest: invitesAbsent,
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: OrgInviteCreate,
            response: { 201: OrgInvite, ...writes, 429: ErrorBody },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.createInvite(token(req), req.params.slug, req.body)),
      );
      app.delete(
        '/orgs/:slug/invites/:inviteId',
        {
          onRequest: invitesAbsent,
          bodyLimit: EMPTY_BODY_BYTES,
          schema: { tags: ['orgs'], params: InviteParams, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.revokeInvite(token(req), req.params.slug, req.params.inviteId),
          ),
      );
      // The link's own routes (REQ-732 part two): the preview needs no session.
      app.get(
        '/invites/:token',
        {
          onRequest: invitesAbsent,
          schema: {
            tags: ['orgs'],
            params: InviteTokenParams,
            response: { 200: InvitePreview, ...reads },
          },
        },
        async (req, reply) => sendResult(reply, await controller.invitePreview(req.params.token)),
      );
      app.post(
        '/invites/:token/accept',
        {
          onRequest: invitesAbsent,
          bodyLimit: EMPTY_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: InviteTokenParams,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.acceptInvite(token(req), req.params.token)),
      );
      // This month's use against the plan, for owners and admins (REQ-755).
      app.get(
        '/orgs/:slug/usage',
        {
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            // 503 database_busy: the read ran past its timeout (D-2321).
            response: { 200: OrgUsage, ...reads, 503: ErrorBody },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.getUsage(token(req), req.params.slug)),
      );
      app.post(
        '/orgs/:slug/transfer',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: OwnershipTransfer,
            response: { 204: NoBody, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.transferOrg(token(req), req.params.slug, req.body.user_id),
          ),
      );
      done();
    });
  };
}

function token(req: FastifyRequest): string | null {
  return sessionTokenFrom(req.headers.cookie);
}
